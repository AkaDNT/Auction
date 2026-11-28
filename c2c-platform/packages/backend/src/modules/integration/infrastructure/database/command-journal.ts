import type { EntityManager } from 'typeorm';
import { randomUUID } from 'node:crypto';

export class CommandConflictError extends Error {
  readonly code='COMMAND_CONFLICT';
  constructor(){super('Command conflicts with the current state.');this.name='CommandConflictError';}
}
export class CommandJournal {
  async reserve(manager: EntityManager, actorId: string, operation: string, key: string, hash: string): Promise<unknown|null> {
    if(!manager.queryRunner?.isTransactionActive) throw new Error('Command journal requires an active transaction.');
    await manager.query(`INSERT INTO integration.command_idempotency(id,actor_id,operation,idempotency_key,request_hash)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT(actor_id,operation,idempotency_key) DO NOTHING`,[randomUUID(),actorId,operation,key,hash]);
    const [row]=await manager.query(`SELECT request_hash,result_payload,completed_at FROM integration.command_idempotency
      WHERE actor_id=$1 AND operation=$2 AND idempotency_key=$3 FOR NO KEY UPDATE`,[actorId,operation,key]);
    if(!row||row.request_hash!==hash) throw new CommandConflictError();
    return row.completed_at===null?null:row.result_payload;
  }
  async complete(manager: EntityManager, actorId:string, operation:string, key:string, resourceId:string, result:unknown,
    resourceType = 'seller.profile'):Promise<void>{
    await manager.query(`UPDATE integration.command_idempotency SET result_resource_type=$6,result_resource_id=$4,
      result_payload=$5::jsonb,completed_at=clock_timestamp() WHERE actor_id=$1 AND operation=$2 AND idempotency_key=$3`,
    [actorId,operation,key,resourceId,JSON.stringify(result),resourceType]);
  }
  async recordSubmission(manager: EntityManager, actorId:string, sellerId:string, profileVersion:string, aggregateVersion:string):Promise<void>{
    const payload={sellerId,profileVersion,testData:true};
    await manager.query(`INSERT INTO integration.audit_logs(id,actor_id,action,resource_type,resource_id,after_data)
      VALUES($1,$2,'seller.profile.submitted','seller.profile',$3,$4::jsonb)`,[randomUUID(),actorId,sellerId,JSON.stringify(payload)]);
    await manager.query(`INSERT INTO integration.outbox_events(event_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,payload)
      VALUES($1,'seller.profile',$2,$3,'seller.profile.submitted.v1',1,$4::jsonb)`,[randomUUID(),sellerId,aggregateVersion,JSON.stringify(payload)]);
  }
  async recordReview(manager: EntityManager, actorId:string, sellerId:string, profileVersion:string,
    aggregateVersion:string, decision:'APPROVED'|'REJECTED', reason:string):Promise<void>{
    const payload={sellerId,profileVersion,decision,testData:true};
    await manager.query(`INSERT INTO integration.audit_logs(id,actor_id,action,resource_type,resource_id,reason,after_data)
      VALUES($1,$2,'seller.profile.reviewed','seller.profile',$3,$4,$5::jsonb)`,
    [randomUUID(),actorId,sellerId,reason,JSON.stringify(payload)]);
    await manager.query(`INSERT INTO integration.outbox_events(event_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,payload)
      VALUES($1,'seller.profile',$2,$3,'seller.profile.reviewed.v1',1,$4::jsonb)`,
    [randomUUID(),sellerId,aggregateVersion,JSON.stringify(payload)]);
  }
}
