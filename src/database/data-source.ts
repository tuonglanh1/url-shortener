import { DataSource, DataSourceOptions } from 'typeorm';
import { ShareLink } from '../share-link/share-link.entity';
import { CreateDevBaseTables1760700000000 } from './migrations/1760700000000-create-dev-base-tables';
import { CreateShareLinks1760700000001 } from './migrations/1760700000001-create-share-links';

export const dataSourceOptions: DataSourceOptions = {
  type: 'postgres',
  url: process.env.DATABASE_URL ?? 'postgres://youpass:youpass@localhost:5432/youpass',
  entities: [ShareLink],
  migrations: [CreateDevBaseTables1760700000000, CreateShareLinks1760700000001],
  // Schema is owned by migrations; never let the ORM alter tables at boot
  synchronize: false,
};

// Used by the TypeORM CLI (npm run migration:run)
export default new DataSource(dataSourceOptions);
