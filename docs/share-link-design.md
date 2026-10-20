# Technical Design: Chia sẻ bài làm qua URL rút gọn (`youpass.vn/s/:id`)

> Trạng thái: Draft · Phạm vi: Backend (NestJS + PostgreSQL + Redis) · Ngày: 2026-10-17

---

## 1. Phạm vi & giả định

**Trong phạm vi**

- Học sinh tạo link chia sẻ cho một bài làm **đã được chấm**, rồi bật/tắt (tạm thời) hoặc xoá (vĩnh viễn) link đó.
- Endpoint công khai resolve `/s/:id`: trả nội dung bài làm và kết quả chấm cho người xem.
- Đếm lượt xem (có khử trùng lặp) và ước lượng số người xem duy nhất. Chủ bài xem được các số liệu này.
- Cache, rate limiting, chống dò ID, metrics.

**Ngoài phạm vi**

- Link có hạn dùng, link có mật khẩu, custom alias.
- Preview Open Graph theo từng bài (ảnh/điểm hiển thị khi dán link lên Facebook/Zalo). Mọi link chỉ dùng chung một bộ OG tag tĩnh.
- Dashboard analytics theo ngày/nguồn truy cập/địa lý.
- Phân phối audio Speaking: giả định đã có cơ chế signed URL riêng, tài liệu này không bàn.

**Giả định**

| # | Giả định |
|---|---|
| A1 | [Giả định: 50.000 link/ngày, tức ~18 triệu/năm. Thiết kế cho **10⁸ link** trong 5 năm.] |
| A2 | [Giả định: đọc:ghi = 100:1, tức ~5 triệu resolve/ngày, trung bình ~58 rps. Khi một bài lan truyền, **một link** có thể đạt ~2.000 rps; tổng hệ thống đỉnh ~3.000 rps.] |
| A3 | [Giả định: bảng `submissions(id uuid, user_id, graded_at, deleted_at, ...)` dùng soft delete. Bảng `users(id uuid, status: active/suspended/deleted, display_name)`.] |
| A4 | [Giả định: auth dùng JWT, đã có sẵn `JwtAuthGuard` và `OptionalJwtAuthGuard` (gắn `req.user` nếu có token). Đã bật `ValidationPipe` và `cookie-parser`.] |
| A5 | [Giả định: Redis là một primary + replica (Sentinel hoặc managed), bật AOF `everysec`, nằm cùng VPC với API (RTT < 1ms). **Mọi lệnh đều đọc/ghi trên primary.**] |
| A6 | [Giả định: payload công khai của một bài (đề bài, bài viết, điểm, nhận xét) ≤ ~20KB.] |
| A7 | p95 < 50ms được đo **phía server**, từ lúc load balancer nhận request đến khi trả response, không tính mạng của người dùng. |

---

## 2. Sinh short ID

| Tiêu chí | Random base62 (CSPRNG) | Counter + encode base62 | Hash (vd. SHA-256 của submissionId + salt, cắt ngắn) |
|---|---|---|---|
| Độ dài với 10⁸ link | Tự chọn theo entropy, ở đây là 11 ký tự | 5 ký tự, tăng dần theo thời gian | Tự chọn khi cắt, ở đây là 11 ký tự |
| Xác suất trùng | Rất nhỏ nhưng ≠ 0. Xử lý bằng UNIQUE + retry | 0 (counter đơn điệu) | Giống random sau khi cắt. Ngoài ra **cùng input luôn ra cùng ID** |
| Chống dò (enumeration) | Tốt: không có cấu trúc, entropy ~65 bit | **Kém**: ID liên tiếp, dò `id±1` là ra bài người khác. Hashids/Feistel chỉ che mắt, không phải mật mã, và để lộ số lượng link | Tốt nếu salt bí mật |
| Thu hồi vĩnh viễn | ID mới mỗi lần tạo | ID mới | **Sai ngữ nghĩa**: xoá rồi tạo lại sinh lại đúng URL cũ, làm URL đã thu hồi sống lại |
| Vận hành | Không cần phối hợp giữa các instance | Cần sequence chung (PG sequence vẫn ổn) | Không cần phối hợp |

**Chọn: random base62, 11 ký tự, sinh bằng `crypto.randomBytes` và rejection sampling.**

- **Độ dài.** Không gian ID là 62¹¹ ≈ 5,2·10¹⁹ (~65,5 bit, ngang ID video YouTube). Với 10⁸ link đang tồn tại, mỗi lần đoán ngẫu nhiên chỉ trúng với xác suất ≈ 1,9·10⁻¹². Giả sử một botnet vượt được rate limit và dò 10¹⁰ lần/năm, kỳ vọng tìm được khoảng 0,02 bài. Nếu dùng 10 ký tự, con số này tăng 62 lần (~1,2 bài/năm). Thêm 1 ký tự gần như không tốn gì nên chọn 11.
- **Xác suất trùng và cách xử lý.** Mỗi lần insert trùng với xác suất ≈ N/62¹¹ ≈ 2·10⁻¹². Tuy nhiên, theo bài toán ngày sinh, xác suất *có ít nhất một* lần trùng trong toàn bộ vòng đời là N²/2S ≈ 10⁻⁴, không phải bằng 0. Vì vậy vẫn bắt buộc có PRIMARY KEY. Khi gặp lỗi `23505` trên `share_links_pkey`, sinh ID mới và thử lại tối đa 3 lần. Không kiểm tra trước bằng SELECT vì cách đó vẫn race giữa các instance.
- **Rejection sampling.** Lấy `byte % 62` trực tiếp sẽ bị lệch phân phối (modulo bias). Ta bỏ các byte ≥ 248 (= 62·4) để mọi ký tự có xác suất như nhau. Việc này giữ đúng entropy đã tính ở trên.
- **Trade-off.** URL dài hơn counter 6 ký tự (`/s/aZ3kP9xQ2mL` so với `/s/1Bx9k`). Đây là cái giá chấp nhận được, vì đổi lại một bài làm cá nhân không thể bị dò ra.

---

## 3. Mô hình dữ liệu

```sql
CREATE TYPE share_link_status AS ENUM ('active', 'disabled', 'deleted');

CREATE TABLE share_links (
  id                  varchar(11)       NOT NULL,
  submission_id       uuid              NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
  owner_id            uuid              NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status              share_link_status NOT NULL DEFAULT 'active',
  version             bigint            NOT NULL DEFAULT 1,
  view_count          bigint            NOT NULL DEFAULT 0,
  unique_viewers      integer           NOT NULL DEFAULT 0,
  unique_viewers_hll  bytea,                         -- bản sao HyperLogLog của Redis
  created_at          timestamptz       NOT NULL DEFAULT now(),
  updated_at          timestamptz       NOT NULL DEFAULT now(),
  disabled_at         timestamptz,
  deleted_at          timestamptz,
  CONSTRAINT share_links_pkey PRIMARY KEY (id),
  CONSTRAINT chk_share_links_id_format CHECK (id ~ '^[0-9A-Za-z]{11}$'),
  CONSTRAINT chk_share_links_deleted_at CHECK ((status = 'deleted') = (deleted_at IS NOT NULL))
);

-- Mỗi bài làm có tối đa 1 link "còn sống" (active hoặc disabled)
CREATE UNIQUE INDEX uq_share_links_submission_live
  ON share_links (submission_id) WHERE status <> 'deleted';

-- Trang "link của tôi" + vô hiệu hoá hàng loạt khi khoá tài khoản
CREATE INDEX idx_share_links_owner_created ON share_links (owner_id, created_at DESC);

-- Idempotency cho job flush view (mục 7)
CREATE TABLE share_link_view_flushes (
  batch_id   uuid PRIMARY KEY,
  flushed_at timestamptz NOT NULL DEFAULT now()
);
```

**Các quyết định chính**

- **Trạng thái và chuyển trạng thái.** `active ⇄ disabled` có thể đổi qua lại; từ `active` hoặc `disabled` sang `deleted` là **một chiều**. Chiều này được đảm bảo ngay trong câu `UPDATE ... WHERE status <> 'deleted'`, nên kể cả khi có request đồng thời, link đã xoá cũng không thể sống lại. Trade-off là muốn có lại link thì học sinh phải tạo link mới với ID mới. Đây đúng là ý nghĩa của "xoá vĩnh viễn".
- **Xoá mềm (tombstone) thay vì `DELETE`.** Giữ lại row giúp trả được 410 cho link đã xoá, giữ ID không bao giờ được cấp lại, và còn dấu vết khi cần audit. Row tombstone không chứa nội dung bài nên không giữ thêm dữ liệu cá nhân. Chi phí là khoảng 150 byte/row; có thể dọn tombstone cũ hơn 1 năm nếu cần.
- **Quy tắc 1 bài làm : tối đa 1 link còn sống**, được đảm bảo bằng partial unique index. Nhờ vậy UX chỉ cần một công tắc, view được gom về một chỗ, và `POST create` trở nên idempotent: double-click không tạo ra hai link. Nếu học sinh muốn "đổi link" (vô hiệu hoá URL đã phát tán), họ xoá link cũ rồi tạo link mới. Lịch sử các link đã xoá vẫn nằm trong bảng.
- **`owner_id` được denormalize** từ `submissions.user_id`. Nhờ đó kiểm tra quyền chủ link chỉ cần một điều kiện `WHERE` thay vì JOIN, và khoá tài khoản có thể tìm mọi link qua index. Rủi ro lệch dữ liệu thấp vì chủ của một bài làm không bao giờ thay đổi.
- **`version`** tăng ở mọi thay đổi làm đổi kết quả resolve: đổi trạng thái link, bài bị xoá hoặc chấm lại, chủ bài bị khoá. Cột này là nền tảng chống race condition với cache (mục 5.4).
- **`view_count` nằm ngay trên `share_links`** thay vì một bảng event. Ở quy mô hiện tại, mỗi 30 giây chỉ có một lệnh `UPDATE` theo lô, nên không cần lưu từng event. Trade-off là không có thống kê theo ngày (xem mục 11).

---

## 4. API

| Method & path | Auth | Mô tả | Thành công |
|---|---|---|---|
| `POST /api/submissions/:submissionId/share-link` | Chủ bài | Tạo link, hoặc trả link đang có (idempotent) | `201` nếu tạo mới, `200` nếu đã có |
| `GET /api/submissions/:submissionId/share-link` | Chủ bài | Xem link + số liệu view | `200` |
| `PATCH /api/share-links/:id` body `{ "enabled": bool }` | Chủ bài | Bật/tắt | `200` |
| `DELETE /api/share-links/:id` | Chủ bài | Xoá vĩnh viễn (idempotent) | `204` |
| `GET /api/s/:id` | Công khai (token tuỳ chọn) | Resolve: trả nội dung bài | `200` |

**Ví dụ**

```http
POST /api/submissions/7f1c.../share-link
→ 201 Created
{ "id": "aZ3kP9xQ2mL", "url": "https://youpass.vn/s/aZ3kP9xQ2mL",
  "status": "active", "viewCount": 0, "uniqueViewers": 0, "createdAt": "2026-10-17T08:00:00Z" }

PATCH /api/share-links/aZ3kP9xQ2mL   { "enabled": false }
→ 200 OK  { "id": "aZ3kP9xQ2mL", "status": "disabled", ... }

GET /api/s/aZ3kP9xQ2mL
→ 200 OK   Cache-Control: private, no-store
{ "id": "aZ3kP9xQ2mL",
  "submission": { "type": "writing", "taskType": "task2", "prompt": "...", "content": "...",
                  "overallBand": 6.5, "criteria": { "TR": 6, "CC": 7, "LR": 6.5, "GRA": 6.5 },
                  "feedback": "...", "gradedAt": "2026-10-16T10:00:00Z", "authorDisplayName": "Lan P." } }

→ 403 { "statusCode": 403, "code": "SHARE_LINK_DISABLED", "message": "Chủ bài đã tạm tắt chia sẻ" }
```

Response công khai **không chứa** `submissionId`, `ownerId` hay bất kỳ ID nội bộ nào, để short ID là cách truy cập duy nhất vào bài.

**Mã lỗi của resolve**

| Tình huống | HTTP | `code` | Lý do chọn |
|---|---|---|---|
| ID sai định dạng hoặc không tồn tại | 404 | `SHARE_LINK_NOT_FOUND` | Chuẩn cho tài nguyên không có |
| Chủ bài tắt chia sẻ | 403 | `SHARE_LINK_DISABLED` | Tài nguyên có, nhưng hiện từ chối phục vụ và có thể bật lại. SPA hiện "Chủ bài đã tạm tắt chia sẻ". Không dùng 401 vì người xem đăng nhập cũng không giúp gì |
| Tài khoản chủ bài bị khoá | 403 | `SHARE_LINK_UNAVAILABLE` | Trạng thái tạm thời. Dùng thông điệp chung chung để không lộ việc tài khoản học sinh bị khoá |
| Link đã xoá / bài bị xoá / tài khoản bị xoá | 410 | `SHARE_LINK_GONE` | Vĩnh viễn: SPA báo "link đã bị gỡ", crawler và cache bỏ URL |
| Vượt rate limit | 429 | `RATE_LIMITED` | Kèm header `Retry-After` |

Các API của chủ bài trả **404** cho cả trường hợp "không tồn tại" lẫn "không phải của bạn", để không lộ sự tồn tại của bài người khác. Riêng việc bật lại một link đã xoá trả **409** `SHARE_LINK_DELETED`.

*Trade-off 404/403/410:* việc phân biệt các mã này cho kẻ dò ID biết "ID này từng tồn tại", nhưng không lộ nội dung. Với entropy 65 bit, thông tin đó gần như vô giá trị. Ngược lại, nếu luôn trả 404, người xem sẽ tưởng link hỏng và gửi ticket hỗ trợ. Vì vậy chọn phân biệt.

**Redirect 301/302 hay JSON?** Chọn **JSON**. `/s/:id` là một route của SPA (index.html tĩnh từ CDN), sau đó SPA gọi `GET /api/s/:id` cùng origin.

| | 301 | 302 | JSON cho SPA (chọn) |
|---|---|---|---|
| Thu hồi quyền | **Hỏng**: trình duyệt và proxy cache 301 vô thời hạn. URL đích (dài) trở thành một quyền truy cập thứ hai cũng phải kiểm tra | URL đích lộ ra và trở thành một capability độc lập, phải kiểm tra quyền ở **hai** nơi | Chỉ có **một điểm kiểm tra**, và mỗi lần lấy nội dung đều đi qua nó |
| Đếm view | Lần mở sau không tới server nên **đếm thiếu** | Đếm được | Đếm được ở đúng request lấy nội dung |
| Độ trễ | 1 lần redirect | Thêm 1 vòng request | SPA shell lấy từ CDN, cộng 1 API call |
| Nhược điểm | | | Crawler không chạy JS nên không thấy nội dung, chỉ có OG tag chung. Đây cũng là một bộ lọc bot miễn phí |

Response resolve luôn có `Cache-Control: private, no-store`, để không cache trình duyệt hay CDN nào giữ lại nội dung sau khi link bị thu hồi. Service worker của SPA [Giả định] phải loại trừ `/api/s/*` khỏi cache offline.

---

## 5. Luồng đọc & caching

### 5.1 Chiến lược

- **Đọc: cache-aside.** Key `sl:v1:{id}` chứa giá trị `"{version}|{json}"`. JSON gồm `outcome` (`active`, `disabled`, `unavailable`, `gone` hoặc `not_found`), `ownerId` và payload công khai của bài. Giá trị này là **kết quả resolve đã tính sẵn**: nó gồm cả kết quả JOIN với submission và user, nên khi cache hit thì chỉ cần **1 lệnh `GET`** và vài phép so sánh trong bộ nhớ.
- **Ghi (mọi thay đổi trạng thái): write-through có điều kiện version.** Sau khi DB commit, writer đọc lại trạng thái mới nhất từ DB rồi ghi cache bằng script Lua `setIfNewer`. Script chỉ ghi khi version mới **lớn hơn** version đang có trong cache.
- *Trade-off:* gộp link, bài và user vào một key giúp đường đọc nhanh nhất có thể. Đổi lại, các sự kiện ở bảng khác (xoá bài, chấm lại, khoá tài khoản) phải chủ động tăng `share_links.version` và refresh cache. Có tối đa vài trăm link mỗi user nên việc này rẻ.

### 5.2 TTL

| outcome | TTL | Lý do |
|---|---|---|
| `active` | 60s + jitter 10% | TTL là **lưới an toàn** khi một lần invalidation bị thất bại, nên nó cũng chính là độ trễ thu hồi tệ nhất. Một link viral 2.000 rps chỉ miss 1 lần mỗi phút trên mỗi instance, nên hit ratio vẫn ≈ 99,99% |
| `disabled`, `unavailable` | 5 phút / 60s | Mọi chuyển trạng thái đều write-through với version lớn hơn, nên TTL dài không làm sai kết quả |
| `gone` | 1 giờ | Trạng thái cuối, không bao giờ thay đổi |
| `not_found` (negative cache) | 30s, version 0 | Chặn việc spam một ID không tồn tại xuống DB. Khi ID đó thật sự được tạo, write-through với version 1 sẽ ghi đè. TTL ngắn để hạn chế bộ nhớ khi bị dò ID ngẫu nhiên |

Jitter giúp các key được nạp cùng lúc không hết hạn cùng lúc. Redis đặt `maxmemory-policy volatile-lru`: các key cache có TTL có thể bị evict, còn hash đếm view thì không có TTL nên không bao giờ bị evict. Evict một key cache chỉ gây thêm một lần đọc DB, **không bao giờ** gây ra dữ liệu cũ.

### 5.3 Độ trễ thu hồi tối đa

- **Mục tiêu: ≤ 1s (p99) kể từ lúc API tắt/xoá trả 200.** Write-through chạy đồng bộ *trước* khi trả response, nên khi học sinh thấy "Đã tắt" thì mọi resolve sau đó đều trả 403/410.
- **Chặn trên: ~66s.** Nếu Redis không ghi được sau 3 lần retry (ví dụ partition giữa một instance và Redis), giá trị cũ tự hết hạn sau TTL `active`. Lỗi này được log và báo động (mục 8).
- **Vì sao chấp nhận được:** ai đã mở bài trước đó thì đã thấy nội dung rồi (và có thể đã chụp màn hình), nên việc thu hồi chỉ có ý nghĩa với người xem *mới*. Muốn chặn trên nhỏ hơn thì phải giảm TTL `active`, khiến tải DB tăng tương ứng. Muốn đạt chặn trên bằng 0 thì phải bỏ cache, tức là không còn đạt được p95 < 50ms.

### 5.4 Race condition giữa thu hồi và cache

Race kinh điển khi dùng `DEL`: (1) reader R bị miss và đọc DB thấy `active` (version 5); (2) writer W commit `disabled` (version 6) rồi `DEL` key; (3) R `SET` giá trị `active` cũ vào cache. Kết quả là link đã tắt vẫn mở được cho tới khi TTL hết hạn.

Cách xử lý: **không dùng DEL**. W ghi tombstone version 6, còn R ghi qua `setIfNewer` với version 5. Trong mọi thứ tự xen kẽ, giá trị cuối cùng trong cache luôn là bản có version lớn nhất. Writer luôn đọc lại DB *sau* khi commit, nên hai writer đồng thời (tắt rồi bật nhanh) cũng hội tụ về trạng thái mới nhất. Đã loại "delayed double delete" vì nó dựa vào ước lượng thời gian, vẫn để hở một khoảng race.

### 5.5 Chống cache stampede

Khi key của một link viral hết hạn, hàng nghìn request có thể cùng bị miss. Cách xử lý là **single-flight trong từng process**: một `Map<id, Promise>` gộp các lần miss đồng thời của cùng một ID thành một truy vấn DB. Với N instance, mỗi lần hết hạn có tối đa N truy vấn PK lookup, chẳng đáng kể với PostgreSQL. Cộng thêm TTL jitter để các key khác nhau không hết hạn đồng loạt.

*Đã loại distributed lock* (`SET NX` + chờ): nó thêm độ trễ chờ và cần xử lý khi lock holder chết, trong khi chỉ tiết kiệm được N−1 truy vấn rẻ.

### 5.6 Ngân sách độ trễ (cache hit)

Gồm rate limit (1 RTT Redis, ~0,5ms), `GET` cache (~0,5–1ms với 20KB), parse JSON (~0,2ms), overhead NestJS (~1–3ms), và việc ghi nhận view chạy nền, không chờ. Tổng khoảng **3–8ms**, dư nhiều so với 50ms. Client Redis đặt `commandTimeout: 30ms`. Nếu Redis lỗi, request được coi như miss và đọc thẳng DB: chậm hơn nhưng vẫn đúng.

### 5.7 Có nên dùng CDN?

- **Có, cho SPA shell** (`/s/*`, JS, CSS): đây là nội dung giống nhau với mọi link và không chứa dữ liệu bài.
- **Không, cho `/api/s/:id`** ở quy mô hiện tại, vì ba lý do:
  1. Purge trên CDN mất từ vài giây (Cloudflare) đến vài phút (CloudFront invalidation) và không có SLA, làm hỏng mục tiêu thu hồi ≤ 1s.
  2. Edge trả kết quả thì request không về origin, nên không đếm được view.
  3. Response phụ thuộc người xem (bỏ qua view của chủ bài, cookie). Mục 11 mô tả khi nào nên dùng micro-cache tại edge.

---

## 6. Kiểm tra quyền truy cập

**Thứ tự kiểm tra trong `resolve`:**

1. **Định dạng ID** (regex `^[0-9A-Za-z]{11}$`). ID sai trả 404 ngay, không chạm Redis hay DB và không tạo negative cache rác. Đây là bước rẻ nhất và lọc được phần lớn traffic dò ID kém chất lượng.
2. **Rate limit theo IP** (guard, 1 RTT Redis).
3. **Đọc cache.** Khi hit, chỉ cần đọc `outcome` đã tính sẵn.
4. **Khi miss**, một câu SQL `share_links LEFT JOIN submissions LEFT JOIN users` theo PK, rồi đánh giá theo thứ tự:
   - (a) link không tồn tại → `not_found`
   - (b) `status = deleted`, hoặc bài đã xoá, hoặc tài khoản chủ bài đã xoá → `gone`
   - (c) `status = disabled` → `disabled`
   - (d) chủ bài không ở trạng thái `active` (ví dụ bị khoá) → `unavailable`
   - (e) còn lại → `active`

   Lý do: kiểm tra trạng thái **vĩnh viễn trước trạng thái tạm thời**. Như vậy một link đã tắt mà bài cũng bị xoá sẽ trả 410, giúp client biết đừng chờ link được bật lại. Toàn bộ các bước nằm trong một câu SQL nên thứ tự không làm tăng số round-trip.

**Vì sao kiểm tra ở thời điểm *nạp cache*, không phải ở *mỗi request*:** làm vậy giữ đường hit chỉ còn 1 lệnh `GET`. Độ "tươi" của trạng thái bài và tài khoản được đảm bảo theo cách sau: các handler của sự kiện `submission.deleted`, `submission.regraded`, `user.suspended` và `user.deleted` gọi `refreshLinks({ submissionId | ownerId })`, hàm này tăng `version` rồi write-through. Nhờ vậy những thay đổi này có cùng độ trễ thu hồi ≤ 1s như việc tắt link, và TTL 60s là lưới an toàn nếu handler bị lỗi. [Giả định: các module Submission và User đã phát domain event, ví dụ qua `@nestjs/event-emitter` trong cùng process, hoặc gọi trực tiếp service.]

---

## 7. Đếm view

### 7.1 Kiến trúc

```
resolve (active) ──fire-and-forget──▶ Redis Lua recordShareView (1 RTT, nguyên tử)
                                        ├─ SET NX sl:seen:{id}:{fp} EX 1800   (dedupe)
                                        ├─ HINCRBY sl:views:pending {id} 1    (chỉ khi lần đầu trong cửa sổ)
                                        ├─ PFADD sl:uv:{id} {viewerHash}      (unique viewer)
                                        └─ SADD sl:uv:dirty {id}              (chỉ khi HLL thay đổi)

@Interval(30s) + Redis lock ──▶ RENAMENX pending→flushing ──▶ 1 UPDATE theo lô xuống PG ──▶ DEL flushing
```

- **Không làm chậm request đọc.** `recordView` không được `await`, và mọi lỗi đều bị nuốt (log warning). Đếm thiếu một view vẫn tốt hơn làm request đọc chậm đi hay lỗi.
- **Script Lua** giúp dedupe và tăng counter diễn ra trong một round-trip và nguyên tử: hai request cùng lúc của một người không thể cùng vượt qua bước dedupe.
- **Flush định kỳ theo lô.** Mỗi 30 giây chỉ có một lệnh `UPDATE ... FROM unnest(...)`, thay vì ~58 lần ghi PG mỗi giây làm tăng row lock và WAL trên đúng những row nóng nhất. Trade-off là số liệu chủ bài nhìn thấy trễ ≤ 30s.

### 7.2 Khử trùng lặp (refresh)

**Một view = một danh tính trong cửa sổ 30 phút.** Danh tính được chọn theo độ ổn định:

1. Người xem đã đăng nhập dùng `userId`.
2. Người xem có cookie `yp_vid` (UUID ngẫu nhiên, httpOnly, sống 1 năm, path `/api/s`) dùng `visitorId`.
3. **Lần đầu, chưa có cookie**, dùng `IP + User-Agent`, đồng thời đánh dấu luôn `visitorId` vừa cấp. Nhờ đó lần refresh sau (đã có cookie) không bị đếm lại. Nếu trình duyệt chặn cookie, refresh vẫn bị dedupe qua IP+UA.

Mọi danh tính đều được băm bằng `HMAC-SHA256(secret, ...)` trước khi lưu, nên Redis không chứa IP hay UA thô và không thể dò ngược fingerprint.

*Trade-off:* mạng di động ở Việt Nam dùng CGNAT nhiều, nên hai người lạ cùng IP và cùng model điện thoại, cùng mở link lần đầu trong 30 phút, sẽ chỉ được tính một view. Người quay lại đã có cookie nên vẫn được tính đúng. Đếm thiếu một ít được chấp nhận, vì đếm thừa (spam refresh) mới là thứ làm số liệu mất ý nghĩa.

**Unique viewers** được ước lượng bằng HyperLogLog (sai số chuẩn 0,81%, tối đa 12KB mỗi link, ở dạng sparse chỉ vài chục byte khi ít người xem). Key HLL có TTL 7 ngày tính từ view gần nhất. Job flush lưu bytes thô của HLL vào `unique_viewers_hll`. Nếu key trong Redis đã hết hạn rồi được tạo lại, job sẽ `PFMERGE` với bản lưu ở PG. Phép hợp có tính idempotent, nên không mất số unique cũ mà cũng không đếm trùng. Request không có cookie mà IP+UA đã được thấy trong cửa sổ dedupe thì không được `PFADD`: `visitorId` của nó vừa được cấp mới nên sẽ bị tính thành một người mới, khiến `uniqueViewers` vượt `viewCount`.

### 7.3 Lọc bot

- Crawler preview (Facebook, Zalo, Telegram...) **không chạy JS**, nên chúng không bao giờ gọi `/api/s/:id`. Đây là bộ lọc chính.
- Bỏ qua request thiếu User-Agent, hoặc có UA khớp `bot|crawler|spider|facebookexternalhit|HeadlessChrome|curl|python-requests|...`. **Không** chặn `Zalo`, `FBAN` hay `FB_IAB`: đó là in-app browser của người dùng thật, chiếm phần lớn traffic chia sẻ ở Việt Nam.
- Rate limit (mục 8) chặn những client vượt ngưỡng trước khi kịp được đếm.
- Phần còn sót là headless browser giả UA. Chấp nhận phần này: chi phí phát hiện (JS challenge, fingerprint nâng cao) không tương xứng với giá trị của một con số view.

### 7.4 View của chính chủ bài

Nếu `req.user.id === ownerId` thì không đếm. Giới hạn: khi chủ bài mở link lúc chưa đăng nhập (ví dụ mở trên máy khác để kiểm tra), view đó vẫn được tính. Chấp nhận giới hạn này vì phân biệt được nữa sẽ phải theo dõi thiết bị chéo tài khoản.

### 7.5 Độ chính xác & rủi ro mất dữ liệu

- **Mức chính xác chấp nhận được:** view là số liệu engagement hiển thị cho học sinh, không dùng để tính tiền. Sai số vài phần trăm là chấp nhận được, nhưng **không được đếm trùng do lỗi hệ thống**.
- **Flush exactly-once.**
  1. `RENAMENX` chuyển `pending` sang `flushing` một cách nguyên tử. View mới sau thời điểm đó rơi vào một `pending` mới.
  2. Mỗi batch nhận một `batch_id` qua `HSETNX` (chỉ gán một lần).
  3. Trong *cùng một transaction*, ghi `INSERT INTO share_link_view_flushes(batch_id) ON CONFLICT DO NOTHING` và `UPDATE view_count`. Nếu batch đã được ghi (crash sau commit nhưng trước khi `DEL`), lần retry sẽ bỏ qua.
  4. Nếu PG lỗi, `flushing` vẫn còn đó và tick sau xử lý lại.

  Job dọn `share_link_view_flushes` cũ hơn 7 ngày.
- **Redis restart:**
  - Có AOF `everysec`: mất tối đa ~1s view.
  - Mất trắng dữ liệu (failover sang replica bị trễ, hoặc node mới tinh): mất phần chưa flush (≤ 30s view) và các key dedupe. Hệ quả là trong 30 phút sau đó, một số người refresh bị đếm thêm một lần.

  Cả hai đều nằm trong mức chấp nhận được. Riêng HLL được khôi phục từ bản lưu ở PG.

---

## 8. Bảo mật & vận hành

**Rate limiting cho `/api/s/:id`** (fixed window trong Redis, `INCR` + `EXPIRE` gom trong 1 pipeline):

| Bucket | Ngưỡng | Lý do |
|---|---|---|
| Mọi request theo IP | 120/phút | Người thật hiếm khi mở quá vài link mỗi phút. Ngưỡng để rộng vì CGNAT khiến nhiều người dùng chung một IP |
| Kết quả 404 theo IP (đếm trong exception filter) | 30 / 10 phút, vượt thì 429 trong 1 giờ | Người thật hầu như không gặp 404 nhiều lần. Đây là tín hiệu rõ nhất của việc dò ID |
| Toàn cục | Cảnh báo khi tỉ lệ 404 vượt 5% | Phát hiện dò ID phân tán qua botnet |

Phía sau load balancer/CDN, chỉ tin `X-Forwarded-For` đến từ proxy đã biết (`app.set('trust proxy', ...)`). Nếu không, kẻ tấn công có thể giả IP để vượt rate limit.

**Chống dò và rò rỉ ID**

- 65 bit entropy (mục 2) kết hợp rate limit 404.
- `Referrer-Policy: no-referrer` trên trang `/s/*`, để link ngoài trong nhận xét không làm lộ URL chia sẻ qua header Referer.
- `X-Robots-Tag: noindex` và `robots.txt` `Disallow: /s/`, để bài làm không lên Google.
- Response công khai không chứa ID nội bộ.
- Nội dung bài được render dưới dạng text (escape), không render HTML, để chống XSS qua bài làm.

**Logging.** Short ID chính là quyền truy cập, nên log chỉ ghi `id` đã mask (`aZ3k*******`) cùng hash. Mỗi request resolve ghi một log có cấu trúc gồm `outcome`, `cache: hit|miss`, `latencyMs` và hash của IP.

**Metrics & alert**

| Metric | Alert |
|---|---|
| `share_resolve_latency_ms{cache=hit\|miss}` p50/p95/p99 | p95 khi hit > 50ms trong 5 phút |
| `share_resolve_total{outcome}`, cache hit ratio | Hit ratio < 80% |
| `share_cache_refresh_failures_total` (write-through thất bại sau retry) | > 0, vì đây là lúc thu hồi có thể trễ tới 66s |
| `share_revoke_to_cache_ms` | p99 > 1s |
| `share_view_flush_duration_ms`, `share_view_flush_failures_total`, số field của `sl:views:pending` | 3 lần flush lỗi liên tiếp, hoặc pending > 100k field |
| `share_rate_limited_total{bucket}`, tỉ lệ 404 | Tỉ lệ 404 > 5% |
| Redis: memory, evictions, độ trễ replication | Memory > 75% |

---

## 9. Sequence diagram

### 9.1 Tạo link

```mermaid
sequenceDiagram
    autonumber
    actor S as Học sinh
    participant API as NestJS API
    participant DB as PostgreSQL
    participant R as Redis
    S->>API: POST /api/submissions/:sid/share-link
    API->>DB: SELECT submission WHERE id, user_id, đã chấm, chưa xoá
    alt Không phải chủ hoặc chưa chấm
        API-->>S: 404
    end
    API->>DB: SELECT link còn sống của submission
    alt Đã có link
        API-->>S: 200 link hiện có (idempotent)
    else Chưa có
        loop Tối đa 3 lần nếu trùng PK
            API->>API: generateShortId() 11 ký tự base62
            API->>DB: INSERT share_links (version = 1)
        end
        Note over API,DB: Vi phạm uq_submission_live nghĩa là request song song đã thắng, trả link đó
        API->>DB: SELECT trạng thái resolve (JOIN)
        API->>R: setIfNewer(sl:v1:id, version 1, active)
        API-->>S: 201 { id, url, status }
    end
```

### 9.2 Mở link (cache hit và cache miss)

```mermaid
sequenceDiagram
    autonumber
    actor V as Người xem
    participant CDN as CDN (SPA tĩnh)
    participant API as NestJS API
    participant R as Redis
    participant DB as PostgreSQL
    V->>CDN: GET /s/aZ3kP9xQ2mL
    CDN-->>V: index.html (OG chung, không có dữ liệu bài)
    V->>API: GET /api/s/aZ3kP9xQ2mL (cookie yp_vid)
    API->>API: Kiểm tra định dạng ID
    API->>R: INCR rate limit theo IP
    API->>R: GET sl:v1:aZ3kP9xQ2mL
    alt Cache hit
        R-->>API: version kèm outcome và payload
    else Cache miss
        R-->>API: nil
        API->>API: single-flight theo id
        API->>DB: SELECT link JOIN submission JOIN user
        DB-->>API: row (version v)
        API->>R: setIfNewer(key, v, payload, ttl)
    end
    alt outcome = active
        API-->>V: 200 JSON, Cache-Control no-store
        API-)R: recordShareView: dedupe, HINCRBY, PFADD (không chờ)
    else disabled hoặc unavailable
        API-->>V: 403
    else gone
        API-->>V: 410
    else not_found
        API-->>V: 404
    end
```

### 9.3 Tắt / xoá link

```mermaid
sequenceDiagram
    autonumber
    actor S as Học sinh
    participant API as NestJS API
    participant DB as PostgreSQL
    participant R as Redis
    actor X as Reader chậm
    X->>DB: (đang miss) đọc link, thấy active version 5
    S->>API: PATCH enabled=false hoặc DELETE /api/share-links/:id
    API->>DB: UPDATE status, version = version + 1 WHERE id, owner_id, status khác deleted
    DB-->>API: affected = 1 (version 6)
    API->>DB: SELECT trạng thái mới nhất
    API->>R: setIfNewer(key, 6, tombstone disabled hoặc gone)
    API-->>S: 200 hoặc 204
    X->>R: setIfNewer(key, 5, active)
    R-->>X: 0, bị từ chối vì 5 nhỏ hơn hoặc bằng 6
    Note over S,R: Mọi resolve sau thời điểm này trả 403 hoặc 410
```

---

## 10. Code

Cấu trúc module: `share-link.entity.ts`, `short-id.ts`, `share-link.types.ts`, `share-link.service.ts`, `view-counter.service.ts`, `share-link.controller.ts`. Dùng TypeORM 0.3, ioredis 5 và `@nestjs/schedule`.

### 10.1 Entity

```typescript
// share-link.entity.ts
import {
  Column, CreateDateColumn, Entity, Index, PrimaryColumn, UpdateDateColumn, ValueTransformer,
} from 'typeorm';

export enum ShareLinkStatus {
  ACTIVE = 'active',
  DISABLED = 'disabled',
  DELETED = 'deleted',
}

// pg trả bigint dạng string; các giá trị ở đây < 2^53 nên đổi sang number an toàn
const bigintToNumber: ValueTransformer = {
  to: (value?: number) => value,
  from: (value: string | null) => (value === null ? null : Number(value)),
};

@Entity('share_links')
// Mỗi bài làm tối đa 1 link chưa xoá (active | disabled)
@Index('uq_share_links_submission_live', ['submissionId'], { unique: true, where: `"status" <> 'deleted'` })
@Index('idx_share_links_owner_created', ['ownerId', 'createdAt'])
export class ShareLink {
  @PrimaryColumn({ type: 'varchar', length: 11, primaryKeyConstraintName: 'share_links_pkey' })
  id!: string;

  @Column({ name: 'submission_id', type: 'uuid' })
  submissionId!: string;

  // Denormalize từ submissions.user_id: kiểm tra chủ link không cần JOIN
  @Column({ name: 'owner_id', type: 'uuid' })
  ownerId!: string;

  @Column({ type: 'enum', enum: ShareLinkStatus, enumName: 'share_link_status', default: ShareLinkStatus.ACTIVE })
  status!: ShareLinkStatus;

  // Tăng ở MỌI thay đổi ảnh hưởng kết quả resolve; cache chỉ nhận version lớn hơn (mục 5.4)
  @Column({ type: 'bigint', default: 1, transformer: bigintToNumber })
  version!: number;

  @Column({ name: 'view_count', type: 'bigint', default: 0, transformer: bigintToNumber })
  viewCount!: number;

  @Column({ name: 'unique_viewers', type: 'integer', default: 0 })
  uniqueViewers!: number;

  // Bytes thô của HyperLogLog trong Redis, dùng để khôi phục khi key Redis mất
  @Column({ name: 'unique_viewers_hll', type: 'bytea', nullable: true, select: false })
  uniqueViewersHll!: Buffer | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;

  @Column({ name: 'disabled_at', type: 'timestamptz', nullable: true })
  disabledAt!: Date | null;

  @Column({ name: 'deleted_at', type: 'timestamptz', nullable: true })
  deletedAt!: Date | null;
}
```

### 10.2 Short ID & kiểu dữ liệu dùng chung

```typescript
// short-id.ts
import { randomBytes } from 'crypto';

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
export const SHORT_ID_LENGTH = 11;
export const SHORT_ID_PATTERN = /^[0-9A-Za-z]{11}$/;

export function generateShortId(length = SHORT_ID_LENGTH): string {
  let id = '';
  while (id.length < length) {
    for (const byte of randomBytes(length * 2)) {
      // Rejection sampling: bỏ byte >= 248 (= 62*4) để tránh modulo bias
      if (byte >= 248) continue;
      id += ALPHABET[byte % 62];
      if (id.length === length) break;
    }
  }
  return id;
}
```

```typescript
// share-link.types.ts
import { Result } from 'ioredis';

export const REDIS = Symbol('REDIS');

export type ResolveOutcome = 'active' | 'disabled' | 'unavailable' | 'gone' | 'not_found';

export interface PublicSubmission {
  type: 'writing' | 'speaking';
  taskType: string;
  prompt: string;
  content: string | null;
  overallBand: number;
  criteria: Record<string, number>;
  feedback: string;
  gradedAt: string;
  authorDisplayName: string;
}

// Lưu ở Redis dưới dạng "<version>|<json không gồm version>"
export interface CachedResolveEntry {
  version: number;
  outcome: ResolveOutcome;
  ownerId?: string;
  submission?: PublicSubmission;
}

export interface ViewerContext {
  userId?: string;
  visitorId: string;
  visitorIdIsNew: boolean; // true = request không mang cookie, visitorId vừa được cấp
  ip: string;
  userAgent?: string;
}

declare module 'ioredis' {
  interface RedisCommander<Context> {
    setIfNewer(key: string, version: number, payload: string, ttlMs: number): Result<number, Context>;
    recordShareView(
      primaryKey: string, visitorKey: string, pendingKey: string, hllKey: string, dirtyKey: string,
      linkId: string, dedupeSec: number, uniqueElement: string, markVisitor: string, hllTtlSec: number,
    ): Result<number, Context>;
  }
}
```

### 10.3 ShareLinkService

```typescript
// share-link.service.ts
import {
  ConflictException, ForbiddenException, GoneException, Inject, Injectable, Logger, NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import Redis from 'ioredis';
import { DataSource, Not, QueryFailedError, Repository } from 'typeorm';
import { ShareLink, ShareLinkStatus } from './share-link.entity';
import { CachedResolveEntry, PublicSubmission, REDIS, ResolveOutcome, ViewerContext } from './share-link.types';
import { generateShortId, SHORT_ID_PATTERN } from './short-id';
import { ViewCounterService } from './view-counter.service';

const CACHE_PREFIX = 'sl:v1:';
const CACHE_TTL_MS: Record<ResolveOutcome, number> = {
  active: 60_000,
  disabled: 300_000,
  unavailable: 60_000,
  gone: 3_600_000,
  not_found: 30_000,
};
const MAX_ID_ATTEMPTS = 3;
const MAX_REFRESH_ATTEMPTS = 3;

// Chỉ ghi khi key chưa có hoặc version mới > version hiện tại.
// Chống race: reader đọc DB trước khi writer commit mang version cũ → không thể đè tombstone của writer.
const SET_IF_NEWER_LUA = `
local current = redis.call('GET', KEYS[1])
if current then
  local currentVersion = tonumber(string.match(current, '^(%d+)|'))
  if currentVersion and currentVersion >= tonumber(ARGV[1]) then
    return 0
  end
end
redis.call('SET', KEYS[1], ARGV[1] .. '|' .. ARGV[2], 'PX', ARGV[3])
return 1
`;

@Injectable()
export class ShareLinkService {
  private readonly logger = new Logger(ShareLinkService.name);
  // Single-flight: các cache miss đồng thời cho cùng id trong 1 process dùng chung 1 truy vấn DB
  private readonly inflightLoads = new Map<string, Promise<CachedResolveEntry>>();

  constructor(
    @InjectRepository(ShareLink) private readonly links: Repository<ShareLink>,
    private readonly dataSource: DataSource,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly viewCounter: ViewCounterService,
  ) {
    this.redis.defineCommand('setIfNewer', { numberOfKeys: 1, lua: SET_IF_NEWER_LUA });
  }

  // ---------- Public resolve ----------

  async resolve(id: string, viewer: ViewerContext): Promise<{ id: string; submission: PublicSubmission }> {
    // Chặn sớm ID sai định dạng: không tốn Redis/DB, không sinh negative cache rác
    if (!SHORT_ID_PATTERN.test(id)) throw shareLinkNotFound();

    const entry = (await this.readCache(id)) ?? (await this.loadOnce(id));

    switch (entry.outcome) {
      case 'active':
        // Không await: đếm view không bao giờ làm chậm hay làm lỗi request đọc
        this.viewCounter.recordView(id, entry.ownerId!, viewer);
        return { id, submission: entry.submission! };
      case 'disabled':
        throw new ForbiddenException({ code: 'SHARE_LINK_DISABLED', message: 'Chủ bài đã tạm tắt chia sẻ' });
      case 'unavailable':
        throw new ForbiddenException({ code: 'SHARE_LINK_UNAVAILABLE', message: 'Bài làm hiện không khả dụng' });
      case 'gone':
        throw new GoneException({ code: 'SHARE_LINK_GONE', message: 'Link chia sẻ đã bị gỡ' });
      default:
        throw shareLinkNotFound();
    }
  }

  // ---------- Owner actions ----------

  async createOrGet(submissionId: string, ownerId: string): Promise<{ link: ShareLink; created: boolean }> {
    const [submission] = await this.dataSource.query(
      `SELECT id FROM submissions
        WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL AND graded_at IS NOT NULL`,
      [submissionId, ownerId],
    );
    // 404 cho cả "không tồn tại" lẫn "không phải chủ" → không lộ bài của người khác
    if (!submission) throw new NotFoundException({ code: 'SUBMISSION_NOT_FOUND' });

    const existing = await this.findLiveBySubmission(submissionId);
    if (existing) return { link: existing, created: false };

    for (let attempt = 1; attempt <= MAX_ID_ATTEMPTS; attempt++) {
      const id = generateShortId();
      try {
        // insert() chứ không save(): save() sẽ UPDATE đè row cũ nếu ID trùng
        await this.links.insert({ id, submissionId, ownerId });
        await this.refreshCache(id); // ghi đè negative cache (version 0) nếu ID từng bị dò trúng
        return { link: await this.links.findOneByOrFail({ id }), created: true };
      } catch (err) {
        const constraint = uniqueViolationConstraint(err);
        if (constraint === 'uq_share_links_submission_live') {
          // Race: request tạo song song (double-click) đã thắng → trả link đó, create vẫn idempotent
          const winner = await this.findLiveBySubmission(submissionId);
          if (winner) return { link: winner, created: false };
          continue;
        }
        if (constraint !== 'share_links_pkey') throw err;
        // Trùng short ID (~2e-12 mỗi lần): thử lại với ID mới
      }
    }
    throw new Error('Could not allocate a unique share link id');
  }

  async getForOwner(submissionId: string, ownerId: string): Promise<ShareLink> {
    const link = await this.findLiveBySubmission(submissionId);
    if (!link || link.ownerId !== ownerId) throw shareLinkNotFound();
    return link;
  }

  async setEnabled(id: string, ownerId: string, enabled: boolean): Promise<ShareLink> {
    // Điều kiện status <> 'deleted' nằm trong chính câu UPDATE (atomic): link đã xoá không thể sống lại
    const result = await this.links
      .createQueryBuilder()
      .update()
      .set({
        status: enabled ? ShareLinkStatus.ACTIVE : ShareLinkStatus.DISABLED,
        version: () => 'version + 1',
        disabledAt: enabled ? null : () => 'now()',
      })
      .where('id = :id AND owner_id = :ownerId AND status <> :deleted', {
        id, ownerId, deleted: ShareLinkStatus.DELETED,
      })
      .execute();

    if (!result.affected) {
      const link = await this.links.findOneBy({ id, ownerId });
      if (link?.status === ShareLinkStatus.DELETED) {
        throw new ConflictException({ code: 'SHARE_LINK_DELETED', message: 'Link đã bị xoá vĩnh viễn' });
      }
      throw shareLinkNotFound();
    }

    // Ghi cache TRƯỚC khi trả response: khi client nhận 200, link đã ngừng hoạt động
    await this.refreshCache(id);
    return this.links.findOneByOrFail({ id });
  }

  async delete(id: string, ownerId: string): Promise<void> {
    const result = await this.links
      .createQueryBuilder()
      .update()
      .set({ status: ShareLinkStatus.DELETED, version: () => 'version + 1', deletedAt: () => 'now()' })
      .where('id = :id AND owner_id = :ownerId AND status <> :deleted', {
        id, ownerId, deleted: ShareLinkStatus.DELETED,
      })
      .execute();

    if (!result.affected) {
      const link = await this.links.findOneBy({ id, ownerId });
      if (link?.status !== ShareLinkStatus.DELETED) throw shareLinkNotFound();
      // Xoá lần 2 vẫn 204 (idempotent); refresh lại phòng lần trước ghi cache thất bại
    }
    await this.refreshCache(id);
  }

  /** Gọi từ handler sự kiện: bài bị xoá/chấm lại, tài khoản chủ bài bị khoá/xoá. */
  async refreshLinks(filter: { submissionId: string } | { ownerId: string }): Promise<void> {
    const [column, value] = 'ownerId' in filter
      ? ['owner_id', filter.ownerId]
      : ['submission_id', filter.submissionId];
    const result = await this.links
      .createQueryBuilder()
      .update()
      .set({ version: () => 'version + 1' })
      .where(`${column} = :value AND status <> :deleted`, { value, deleted: ShareLinkStatus.DELETED })
      .returning(['id'])
      .execute();
    await Promise.all((result.raw as { id: string }[]).map((row) => this.refreshCache(row.id)));
  }

  // ---------- Cache ----------

  private async readCache(id: string): Promise<CachedResolveEntry | null> {
    try {
      const raw = await this.redis.get(CACHE_PREFIX + id);
      if (!raw) return null;
      const separator = raw.indexOf('|');
      return { version: Number(raw.slice(0, separator)), ...JSON.parse(raw.slice(separator + 1)) };
    } catch (err) {
      // Redis lỗi/timeout → coi như miss, đọc DB: chậm hơn nhưng vẫn đúng
      this.logger.warn(`share link cache read failed: ${(err as Error).message}`);
      return null;
    }
  }

  private loadOnce(id: string): Promise<CachedResolveEntry> {
    const pending = this.inflightLoads.get(id);
    if (pending) return pending;

    const load = this.loadFromDb(id)
      .then(async (entry) => {
        await this.writeCache(id, entry).catch((err) =>
          this.logger.warn(`share link cache populate failed: ${(err as Error).message}`),
        );
        return entry;
      })
      .finally(() => this.inflightLoads.delete(id));

    this.inflightLoads.set(id, load);
    return load;
  }

  private async writeCache(id: string, entry: CachedResolveEntry): Promise<void> {
    const { version, ...payload } = entry;
    const ttlMs = CACHE_TTL_MS[entry.outcome];
    const jitterMs = Math.floor(Math.random() * ttlMs * 0.1); // tránh nhiều key hết hạn cùng lúc
    await this.redis.setIfNewer(CACHE_PREFIX + id, version, JSON.stringify(payload), ttlMs + jitterMs);
  }

  // Write-through sau khi DB commit: đọc lại trạng thái MỚI NHẤT rồi ghi có kiểm tra version.
  // Không dùng DEL vì DEL để hở khoảng cho reader chậm ghi lại giá trị cũ (mục 5.4).
  private async refreshCache(id: string): Promise<void> {
    for (let attempt = 1; attempt <= MAX_REFRESH_ATTEMPTS; attempt++) {
      try {
        await this.writeCache(id, await this.loadFromDb(id));
        return;
      } catch (err) {
        if (attempt === MAX_REFRESH_ATTEMPTS) {
          // DB đã đúng; cache cũ tự hết hạn sau tối đa TTL active (~66s). Metric này có alert.
          this.logger.error(`share link cache refresh failed id=${maskId(id)}: ${(err as Error).message}`);
          return;
        }
        await sleep(50 * 2 ** attempt);
      }
    }
  }

  private async loadFromDb(id: string): Promise<CachedResolveEntry> {
    const [row] = await this.dataSource.query(
      `SELECT l.status, l.version, l.owner_id,
              s.id AS submission_id, s.deleted_at AS submission_deleted_at, s.type, s.task_type,
              s.prompt, s.content, s.overall_band, s.criteria_scores, s.feedback, s.graded_at,
              u.status AS owner_status, u.display_name
         FROM share_links l
         LEFT JOIN submissions s ON s.id = l.submission_id
         LEFT JOIN users u ON u.id = l.owner_id
        WHERE l.id = $1`,
      [id],
    );
    if (!row) return { version: 0, outcome: 'not_found' };

    const version = Number(row.version);
    // Vĩnh viễn (gone) kiểm tra trước tạm thời (disabled/unavailable) → client nhận đúng ngữ nghĩa
    if (
      row.status === ShareLinkStatus.DELETED ||
      !row.submission_id ||
      row.submission_deleted_at ||
      row.owner_status === 'deleted'
    ) {
      return { version, outcome: 'gone' };
    }
    if (row.status === ShareLinkStatus.DISABLED) return { version, outcome: 'disabled' };
    if (row.owner_status !== 'active') return { version, outcome: 'unavailable' };

    return {
      version,
      outcome: 'active',
      ownerId: row.owner_id,
      submission: {
        type: row.type,
        taskType: row.task_type,
        prompt: row.prompt,
        content: row.content,
        overallBand: Number(row.overall_band),
        criteria: row.criteria_scores,
        feedback: row.feedback,
        gradedAt: new Date(row.graded_at).toISOString(),
        authorDisplayName: row.display_name,
      },
    };
  }

  private findLiveBySubmission(submissionId: string): Promise<ShareLink | null> {
    return this.links.findOne({ where: { submissionId, status: Not(ShareLinkStatus.DELETED) } });
  }
}

function shareLinkNotFound(): NotFoundException {
  return new NotFoundException({ code: 'SHARE_LINK_NOT_FOUND', message: 'Không tìm thấy link chia sẻ' });
}

function uniqueViolationConstraint(err: unknown): string | null {
  if (!(err instanceof QueryFailedError)) return null;
  const driverError = err.driverError as { code?: string; constraint?: string };
  return driverError.code === '23505' ? driverError.constraint ?? null : null;
}

function maskId(id: string): string {
  return `${id.slice(0, 4)}*******`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
```

### 10.4 ViewCounterService

```typescript
// view-counter.service.ts
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { createHmac, randomUUID } from 'crypto';
import Redis from 'ioredis';
import { DataSource } from 'typeorm';
import { REDIS, ViewerContext } from './share-link.types';

const DEDUPE_WINDOW_SEC = 30 * 60;
const HLL_TTL_SEC = 7 * 24 * 3600;
const FLUSH_INTERVAL_MS = 30_000;
const FLUSH_LOCK_TTL_MS = 25_000;
const HLL_FLUSH_BATCH = 500;

const PENDING_KEY = 'sl:views:pending';
const FLUSHING_KEY = 'sl:views:flushing';
const DIRTY_HLL_KEY = 'sl:uv:dirty';
const FLUSH_LOCK_KEY = 'sl:views:flush-lock';
const BATCH_ID_FIELD = '__batch_id';

// KHÔNG chặn "Zalo", "FBAN", "FB_IAB": đó là in-app browser của người dùng thật
const BOT_UA_PATTERN =
  /bot|crawler|spider|slurp|facebookexternalhit|headlesschrome|lighthouse|curl|wget|python-requests|go-http-client|okhttp|java\//i;

// KEYS: 1 dedupe chính, 2 dedupe theo visitorId, 3 pending hash, 4 HLL, 5 dirty set
// ARGV: 1 linkId, 2 cửa sổ dedupe (s), 3 phần tử HLL, 4 '1' nếu cần đánh dấu visitorId, 5 TTL HLL (s)
const RECORD_VIEW_LUA = `
local counted = 0
-- Dedupe: chỉ lần đầu trong cửa sổ 30 phút mới được đếm; refresh sau đó bị bỏ qua
if redis.call('SET', KEYS[1], '1', 'NX', 'EX', ARGV[2]) then
  redis.call('HINCRBY', KEYS[3], ARGV[1], 1)
  counted = 1
end
-- Lần đầu chưa có cookie: đánh dấu luôn visitorId vừa cấp để lần refresh (đã có cookie) không bị đếm lại
if ARGV[4] == '1' then
  redis.call('SET', KEYS[2], '1', 'EX', ARGV[2])
end
-- Request không cookie mà IP+UA đã thấy trong cửa sổ: gần như chắc là refresh của người đã được đếm
-- (trình duyệt chặn cookie). visitorId của nó mới tinh, nếu PFADD sẽ làm phình số unique viewer.
if counted == 1 or ARGV[4] ~= '1' then
  if redis.call('PFADD', KEYS[4], ARGV[3]) == 1 then
    redis.call('SADD', KEYS[5], ARGV[1])
  end
  redis.call('EXPIRE', KEYS[4], ARGV[5])
end
return counted
`;

const RELEASE_LOCK_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
`;

@Injectable()
export class ViewCounterService {
  private readonly logger = new Logger(ViewCounterService.name);
  // [Giả định: secret lấy từ env; xoay vòng secret làm reset dedupe/unique, chấp nhận được]
  private readonly fingerprintSecret = process.env.VIEW_FINGERPRINT_SECRET ?? '';

  constructor(
    @Inject(REDIS) private readonly redis: Redis,
    private readonly dataSource: DataSource,
  ) {
    this.redis.defineCommand('recordShareView', { numberOfKeys: 5, lua: RECORD_VIEW_LUA });
  }

  /** Fire-and-forget: trả về ngay, mọi lỗi chỉ log. */
  recordView(linkId: string, ownerId: string, viewer: ViewerContext): void {
    // Chủ bài xem bài mình: không đếm (nhận diện được khi đã đăng nhập)
    if (viewer.userId && viewer.userId === ownerId) return;
    if (!viewer.userAgent || BOT_UA_PATTERN.test(viewer.userAgent)) return;

    // Dedupe theo danh tính ổn định nhất: userId > cookie visitorId > IP+UA (lần đầu, chưa có cookie)
    const visitorKey = this.dedupeKey(linkId, `v:${viewer.visitorId}`);
    const primaryKey = viewer.userId
      ? this.dedupeKey(linkId, `u:${viewer.userId}`)
      : viewer.visitorIdIsNew
        ? this.dedupeKey(linkId, `n:${viewer.ip}|${viewer.userAgent}`)
        : visitorKey;
    const markVisitor = !viewer.userId && viewer.visitorIdIsNew ? '1' : '';
    const uniqueElement = this.hmac(viewer.userId ? `u:${viewer.userId}` : `v:${viewer.visitorId}`);

    this.redis
      .recordShareView(
        primaryKey, visitorKey, PENDING_KEY, `sl:uv:${linkId}`, DIRTY_HLL_KEY,
        linkId, DEDUPE_WINDOW_SEC, uniqueElement, markVisitor, HLL_TTL_SEC,
      )
      .catch((err) => this.logger.warn(`record view failed: ${(err as Error).message}`));
  }

  @Interval(FLUSH_INTERVAL_MS)
  async flush(): Promise<void> {
    // Mọi instance đều chạy @Interval; lock bảo đảm chỉ 1 instance flush mỗi lượt
    const lockToken = randomUUID();
    const acquired = await this.redis.set(FLUSH_LOCK_KEY, lockToken, 'PX', FLUSH_LOCK_TTL_MS, 'NX');
    if (!acquired) return;
    try {
      await this.flushViewCounts();
      await this.flushUniqueViewers();
    } catch (err) {
      this.logger.error(`view flush failed: ${(err as Error).message}`);
    } finally {
      await this.redis.eval(RELEASE_LOCK_LUA, 1, FLUSH_LOCK_KEY, lockToken);
    }
  }

  private async flushViewCounts(): Promise<void> {
    // Nếu batch "flushing" của lần trước chưa xong (crash, PG lỗi) thì xử lý lại nó, KHÔNG rename đè
    if (!(await this.redis.exists(FLUSHING_KEY))) {
      try {
        // Nguyên tử: view mới sau thời điểm này rơi vào một "pending" mới
        await this.redis.renamenx(PENDING_KEY, FLUSHING_KEY);
      } catch (err) {
        if (/no such key/i.test((err as Error).message)) return; // không có view mới
        throw err;
      }
    }
    // Gán batchId đúng 1 lần cho batch → retry dùng lại cùng id → PG bỏ qua nếu đã ghi
    await this.redis.hsetnx(FLUSHING_KEY, BATCH_ID_FIELD, randomUUID());
    const { [BATCH_ID_FIELD]: batchId, ...deltasByLink } = await this.redis.hgetall(FLUSHING_KEY);
    const linkIds = Object.keys(deltasByLink);
    const deltas = linkIds.map((id) => Number(deltasByLink[id]));

    if (linkIds.length > 0) {
      await this.dataSource.transaction(async (manager) => {
        const inserted: unknown[] = await manager.query(
          `INSERT INTO share_link_view_flushes (batch_id) VALUES ($1)
           ON CONFLICT DO NOTHING RETURNING batch_id`,
          [batchId],
        );
        // Batch đã commit ở lần trước (crash sau commit, trước DEL) → không cộng lần 2
        if (inserted.length === 0) return;
        await manager.query(
          `UPDATE share_links l
              SET view_count = l.view_count + d.delta
             FROM unnest($1::varchar[], $2::bigint[]) AS d(id, delta)
            WHERE l.id = d.id`,
          [linkIds, deltas],
        );
      });
    }
    await this.redis.del(FLUSHING_KEY);
  }

  private async flushUniqueViewers(): Promise<void> {
    // Mất dirty mark khi crash giữa chừng chỉ làm unique_viewers ở PG trễ tới lần PFADD kế tiếp
    const linkIds = await this.redis.spop(DIRTY_HLL_KEY, HLL_FLUSH_BATCH);
    if (linkIds.length === 0) return;

    const rows: { id: string; unique_viewers_hll: Buffer | null }[] = await this.dataSource.query(
      `SELECT id, unique_viewers_hll FROM share_links WHERE id = ANY($1)`,
      [linkIds],
    );

    for (const row of rows) {
      const hllKey = `sl:uv:${row.id}`;
      if (row.unique_viewers_hll) {
        // Key Redis có thể đã hết TTL rồi tạo lại từ đầu → hợp với bản ở PG.
        // PFMERGE là phép hợp (idempotent): merge lại bản cũ không làm đếm trùng.
        const restoreKey = `${hllKey}:restore`;
        await this.redis
          .multi()
          .set(restoreKey, row.unique_viewers_hll, 'EX', 60)
          .pfmerge(hllKey, restoreKey)
          .del(restoreKey)
          .expire(hllKey, HLL_TTL_SEC)
          .exec();
      }
      const [hllBytes, uniqueViewers] = await Promise.all([
        this.redis.getBuffer(hllKey),
        this.redis.pfcount(hllKey),
      ]);
      if (!hllBytes) continue;
      await this.dataSource.query(
        `UPDATE share_links SET unique_viewers = $2, unique_viewers_hll = $3 WHERE id = $1`,
        [row.id, uniqueViewers, hllBytes],
      );
    }
  }

  private dedupeKey(linkId: string, identity: string): string {
    return `sl:seen:${linkId}:${this.hmac(identity)}`;
  }

  // HMAC với secret server: không lưu IP/UA thô, không dò ngược được fingerprint
  private hmac(value: string): string {
    return createHmac('sha256', this.fingerprintSecret).update(value).digest('base64url').slice(0, 16);
  }
}
```

### 10.5 Controller

```typescript
// share-link.controller.ts
import {
  Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Req, Res, UseGuards,
} from '@nestjs/common';
import { IsBoolean } from 'class-validator';
import { randomUUID } from 'crypto';
import { Request, Response } from 'express';
import { JwtAuthGuard, OptionalJwtAuthGuard } from '../auth/guards'; // [Giả định: đã có]
import { ResolveRateLimitGuard } from './resolve-rate-limit.guard'; // [Giả định: hiện thực theo mục 8]
import { ShareLink } from './share-link.entity';
import { ShareLinkService } from './share-link.service';

const PUBLIC_BASE_URL = 'https://youpass.vn';
const VISITOR_COOKIE = 'yp_vid';
const VISITOR_COOKIE_MAX_AGE_MS = 365 * 24 * 3600 * 1000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class SetShareLinkStatusDto {
  @IsBoolean()
  enabled!: boolean;
}

type AppRequest = Request & { user?: { id: string }; cookies?: Record<string, string> };

@Controller('api')
export class ShareLinkController {
  constructor(private readonly shareLinks: ShareLinkService) {}

  @Post('submissions/:submissionId/share-link')
  @UseGuards(JwtAuthGuard)
  async create(
    @Param('submissionId', ParseUUIDPipe) submissionId: string,
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { link, created } = await this.shareLinks.createOrGet(submissionId, req.user!.id);
    res.status(created ? HttpStatus.CREATED : HttpStatus.OK);
    return toOwnerDto(link);
  }

  @Get('submissions/:submissionId/share-link')
  @UseGuards(JwtAuthGuard)
  async getForOwner(@Param('submissionId', ParseUUIDPipe) submissionId: string, @Req() req: AppRequest) {
    return toOwnerDto(await this.shareLinks.getForOwner(submissionId, req.user!.id));
  }

  @Patch('share-links/:id')
  @UseGuards(JwtAuthGuard)
  async setStatus(@Param('id') id: string, @Body() body: SetShareLinkStatusDto, @Req() req: AppRequest) {
    return toOwnerDto(await this.shareLinks.setEnabled(id, req.user!.id, body.enabled));
  }

  @Delete('share-links/:id')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(@Param('id') id: string, @Req() req: AppRequest): Promise<void> {
    await this.shareLinks.delete(id, req.user!.id);
  }

  @Get('s/:id')
  @UseGuards(OptionalJwtAuthGuard, ResolveRateLimitGuard)
  async resolve(@Param('id') id: string, @Req() req: AppRequest, @Res({ passthrough: true }) res: Response) {
    // Không cache ở trình duyệt/CDN: thu hồi phải có hiệu lực ở request kế tiếp
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Robots-Tag', 'noindex');

    // Cấp visitorId TRƯỚC khi resolve để chính request đầu tiên đã đánh dấu được id này (mục 7.2)
    const cookieVisitorId = req.cookies?.[VISITOR_COOKIE];
    const visitorIdIsNew = !cookieVisitorId || !UUID_PATTERN.test(cookieVisitorId);
    const visitorId = visitorIdIsNew ? randomUUID() : cookieVisitorId!;
    if (visitorIdIsNew) {
      res.cookie(VISITOR_COOKIE, visitorId, {
        httpOnly: true, secure: true, sameSite: 'lax', path: '/api/s', maxAge: VISITOR_COOKIE_MAX_AGE_MS,
      });
    }

    return this.shareLinks.resolve(id, {
      userId: req.user?.id,
      visitorId,
      visitorIdIsNew,
      ip: req.ip ?? '',
      userAgent: req.get('user-agent'),
    });
  }
}

function toOwnerDto(link: ShareLink) {
  return {
    id: link.id,
    url: `${PUBLIC_BASE_URL}/s/${link.id}`,
    status: link.status,
    viewCount: link.viewCount,
    uniqueViewers: link.uniqueViewers,
    createdAt: link.createdAt,
  };
}
```

Wiring cho provider `REDIS` (phần duy nhất cần ngoài các file trên):

```typescript
{
  provide: REDIS,
  // commandTimeout ngắn: Redis chậm → fallback DB thay vì kéo p95 lên
  useFactory: () => new Redis(process.env.REDIS_URL!, { commandTimeout: 30, maxRetriesPerRequest: 1 }),
}
```

---

## 11. Trade-off & hướng mở rộng

**Tóm tắt quyết định**

| Quyết định | Phương án đã loại | Lý do loại | Khi nào xem lại |
|---|---|---|---|
| Random base62, 11 ký tự | Counter+encode, hash | Counter bị dò được. Hash làm URL đã xoá sống lại khi tạo lại link | Không cần đổi. Chỉ tăng lên 12 ký tự nếu số link vượt 10¹⁰ |
| JSON cho SPA | 301 / 302 | 301 phá thu hồi và đếm view. 302 tạo thêm một capability thứ hai | Khi marketing cần preview giàu thông tin: thêm edge function render OG tag cho UA crawler, vẫn giữ JSON cho người |
| Cache-aside + write-through có version | DEL thường, delayed double delete | Còn khe race nên link đã tắt có thể sống thêm tới hết TTL | — |
| Single-flight trong process | Distributed lock | Phức tạp hơn mà chỉ tiết kiệm được N−1 truy vấn PK | Khi số instance > ~50 |
| Không cache API ở CDN, không cache in-process | CDN micro-cache, LRU cục bộ | Không thu hồi được tức thì, và không đếm được view | Xem "tải tăng 10x" bên dưới |
| Redis counter + flush 30s | Ghi PG trực tiếp, bảng event, Kafka | Ghi trực tiếp tạo hot-row lock. Kafka là hạ tầng nặng, không cần ở 58 rps | Khi cần analytics theo ngày/nguồn |
| Redis một primary | Redis Cluster | Dữ liệu chỉ vài GB, ~10⁴ ops/s, còn xa giới hạn một node | Khi memory > ~25GB hoặc > 100k ops/s |

**Khi tải tăng 10x** (500k link/ngày, ~600 rps trung bình, đỉnh ~20k rps vào một link):

- **Hot key.** 20k rps × 20KB ≈ 400MB/s đổ ra từ một key Redis, vượt băng thông NIC của một node. Có hai lựa chọn:
  - Cache in-process kiểu LRU với TTL **1–2s**, chỉ bật cho các key có rps cao (đếm tần suất cục bộ).
  - Hoặc CDN `s-maxage=2, stale-while-revalidate=0`, tách phần đếm view sang một beacon riêng (`POST /api/s/:id/view`, không cache).

  Cả hai đều nới độ trễ thu hồi tệ nhất từ ~1s lên ~2–3s. Đây là trade-off chấp nhận được, nhưng phải cập nhật SLA. Song song, nén payload trong cache (gzip ~4x với văn bản).
- **PostgreSQL.** 180 triệu row/năm vẫn ổn với PK lookup. **Không** đưa đường cache-miss sang read replica: độ trễ replication sẽ phá vỡ đảm bảo thu hồi, vì writer đọc lại phải thấy bản mới nhất. Replica chỉ dùng cho trang "link của tôi".
- **Redis Cluster.** Cần gắn hash tag `{linkId}` cho các key trong cùng một script Lua (`sl:seen:{id}:*`, `sl:uv:{id}`). Đồng thời tách `pending` thành nhiều shard (`sl:views:pending:{0..15}`), vì một script không thể chạm vào key ở các slot khác nhau.
- **Analytics.** Khi cần thống kê theo ngày, nguồn hay quốc gia, chuyển sang ghi event vào bảng PG partition theo ngày, hoặc ClickHouse. Chỉ cân nhắc Kafka khi có từ 2 consumer độc lập trở lên. Ở quy mô hiện tại, chưa có yêu cầu nào biện minh cho hạ tầng đó.
