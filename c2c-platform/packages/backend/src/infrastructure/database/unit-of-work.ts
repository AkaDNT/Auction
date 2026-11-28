import type { DataSource, EntityManager } from 'typeorm';

export class TypeOrmUnitOfWork {
  constructor(private readonly dataSource: DataSource) {}

  execute<T>(work: (manager: EntityManager) => Promise<T>): Promise<T> {
    return this.dataSource.transaction('READ COMMITTED', work);
  }
}
