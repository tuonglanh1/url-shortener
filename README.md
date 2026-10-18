# YouPass Share Link

Chia sẻ bài làm IELTS qua URL rút gọn `youpass.vn/s/:id`. Thiết kế chi tiết: [docs/share-link-design.md](docs/share-link-design.md).

## Chạy local

```bash
cp .env.example .env
docker compose up -d          # PostgreSQL 16 + Redis 7 (AOF, volatile-lru)
npm install
set -a && source .env && set +a
npm run migration:run
npm run start:dev
```

`src/database/migrations/1760700000000-create-dev-base-tables.ts` chỉ tạo bảng `users`/`submissions` tối thiểu để chạy local; trong hệ thống YouPass thật các bảng này đã có sẵn và migration này không làm gì.

## Lệnh

| Lệnh | Việc |
|---|---|
| `npm run build` | Compile ra `dist/` |
| `npm test` | Unit test (short ID, thứ tự kiểm tra quyền) |
| `npm run migration:run` | Chạy migration |

## API

| Method & path | Auth |
|---|---|
| `POST /api/submissions/:submissionId/share-link` | Bearer JWT (chủ bài) |
| `GET /api/submissions/:submissionId/share-link` | Bearer JWT (chủ bài) |
| `PATCH /api/share-links/:id` body `{ "enabled": boolean }` | Bearer JWT (chủ bài) |
| `DELETE /api/share-links/:id` | Bearer JWT (chủ bài) |
| `GET /api/s/:id` | Công khai |

Module auth trong `src/auth` chỉ là bản thay thế tối thiểu (JWT HS256, `sub` = user id). Khi gộp vào backend chính, thay bằng auth thật.
