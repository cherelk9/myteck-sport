import { neon } from "@neondatabase/serverless";

export type NeonNotification = {
  id: string; sport: string; eventKey: string; kind: string;
  title: string; message: string; targetUrl: string; createdAt?: string;
};
export type NotificationTombstoneReason = "user_delete" | "ttl_expired" | "admin_delete";

type D1Statement = {
  bind(...values: unknown[]): D1Statement;
  run(): Promise<unknown>;
  all<T = Record<string, unknown>>(): Promise<{results:T[]}>;
};
type D1DatabaseLike = {
  prepare(query:string):D1Statement;
  batch(statements:D1Statement[]):Promise<unknown[]>;
};

async function sha256(value:string):Promise<string>{
  const bytes=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,"0")).join("");
}

/** Accept a lightweight notification on Neon when D1 is quota-limited.
 * The visible row and durable outbox record commit in one Neon transaction.
 */
export async function persistNeonNotificationFallback(
  databaseUrl:string, notification:NeonNotification, operationId:string
):Promise<boolean>{
  if(!databaseUrl) throw new Error("NEON_DATABASE_URL is required for notification relay");
  if(!notification.id||!notification.eventKey||!notification.sport||!notification.title) throw new Error("Invalid notification relay payload");
  const sql=neon(databaseUrl);
  const payload={...notification,createdAt:notification.createdAt??new Date().toISOString()};
  const payloadJson=JSON.stringify(payload);
  const payloadHash=await sha256(payloadJson);
  const result=await sql.transaction([
    sql`INSERT INTO database_sync_outbox(operation_id,entity,operation,row_key,payload_json,status)
      VALUES (${operationId},'sport_notifications','insert',${notification.eventKey},${payloadJson}::jsonb,'pending')
      ON CONFLICT(operation_id) DO NOTHING`,
    sql`WITH receipt AS (
      INSERT INTO database_sync_receipts(operation_id,entity,row_key,payload_sha256)
      VALUES (${operationId},'sport_notifications',${notification.eventKey},${payloadHash})
      ON CONFLICT(operation_id) DO NOTHING RETURNING operation_id
    )
    INSERT INTO sport_notifications(id,sport,event_key,kind,title,message,target_url,created_at)
    SELECT ${notification.id},${notification.sport},${notification.eventKey},${notification.kind},
      ${notification.title},${notification.message},${notification.targetUrl},${payload.createdAt}
    FROM receipt
    WHERE NOT EXISTS(SELECT 1 FROM notification_tombstones WHERE event_key=${notification.eventKey})
    ON CONFLICT(event_key) DO NOTHING`
  ]);
  return Array.isArray(result) && result.length>0;
}

/** Delete exact notification IDs and create tombstones + outbox atomically on Neon. */
export async function deleteNeonNotificationsFallback(
  databaseUrl:string, ids:string[], operationId:string, reason:NotificationTombstoneReason="user_delete",
  knownNotifications:Array<{id:string;event_key:string}>=[]
):Promise<number>{
  const uniqueIds=[...new Set(ids.filter(Boolean))].slice(0,5000);
  if(!uniqueIds.length)return 0;
  const sql=neon(databaseUrl);
  const found=await sql`SELECT id,event_key FROM sport_notifications
    WHERE id IN (SELECT jsonb_array_elements_text(${JSON.stringify(uniqueIds)}::jsonb))` as unknown as Array<{id:string;event_key:string}>;
  const byId=new Map([...found,...knownNotifications].map(row=>[row.id,row]));
  const existing=[...byId.values()];
  const payload={notifications:existing,reason};
  const payloadJson=JSON.stringify(payload);
  const hash=await sha256(payloadJson);
  await sql.transaction([
    sql`INSERT INTO database_sync_outbox(operation_id,entity,operation,row_key,payload_json,status)
      VALUES (${operationId},'sport_notifications','delete',${"ids:"+uniqueIds.length},${payloadJson}::jsonb,'pending')
      ON CONFLICT(operation_id) DO NOTHING`,
    sql`INSERT INTO notification_tombstones(event_key,notification_id,reason)
      SELECT x.event_key,x.id,${reason}
      FROM jsonb_to_recordset(${JSON.stringify(existing)}::jsonb) AS x(id text,event_key text)
      ON CONFLICT(event_key) DO NOTHING`,
    sql`DELETE FROM sport_notifications
      WHERE id IN (SELECT jsonb_array_elements_text(${JSON.stringify(uniqueIds)}::jsonb))`,
    sql`INSERT INTO database_sync_receipts(operation_id,entity,row_key,payload_sha256)
      VALUES (${operationId},'sport_notifications',${"ids:"+uniqueIds.length},${hash})
      ON CONFLICT(operation_id) DO NOTHING`
  ]);
  return existing.length;
}

/** Relay pending Neon-accepted notification operations to D1 after it recovers.
 * D1 mutations and the receipt are committed in one D1 batch; Neon marks the
 * outbox applied only after that batch succeeds.
 */
export async function replayNeonNotificationOutboxToD1(
  databaseUrl:string, db:D1DatabaseLike, limit=100
):Promise<{applied:number;failed:number}>{
  const sql=neon(databaseUrl);
  const safeLimit=Math.max(1,Math.min(500,Math.floor(limit)));
  const rows=await sql`SELECT operation_id,entity,operation,row_key,payload_json,created_at
    FROM database_sync_outbox WHERE entity IN ('sport_notifications','sport_daily_analyses')
      AND status IN ('pending','processing')
    ORDER BY created_at,operation_id LIMIT ${safeLimit}` as unknown as Array<{
      operation_id:string;entity:string;operation:string;row_key:string;payload_json:Record<string,unknown>|string;created_at:string
    }>;
  let applied=0,failed=0;
  for(const row of rows){
    try{
      const payload=typeof row.payload_json==="string"?JSON.parse(row.payload_json):row.payload_json;
      const statements:D1Statement[]=[];
      if(row.entity==="sport_daily_analyses"){
        const a=payload as {id:string;analysisDate:string;sport:string;provider:string;matchCount:number;analysisText:string;generatedAt:string};
        statements.push(db.prepare("INSERT INTO sport_daily_analyses(id,analysis_date,sport,provider,match_count,analysis_text,generated_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(analysis_date,sport) DO UPDATE SET id=excluded.id,provider=excluded.provider,match_count=excluded.match_count,analysis_text=excluded.analysis_text,generated_at=excluded.generated_at WHERE sport_daily_analyses.generated_at <= excluded.generated_at").bind(a.id,a.analysisDate,a.sport,a.provider,a.matchCount,a.analysisText,a.generatedAt));
      }else if(row.operation==="insert"){
        const n=payload as NeonNotification;
        statements.push(db.prepare(`INSERT INTO sport_notifications(id,sport,event_key,kind,title,message,target_url,created_at)
          SELECT ?,?,?,?,?,?,?,? WHERE NOT EXISTS(
            SELECT 1 FROM notification_tombstones WHERE event_key=?
          ) ON CONFLICT(event_key) DO NOTHING`).bind(
            n.id,n.sport,n.eventKey,n.kind,n.title,n.message,n.targetUrl,n.createdAt??row.created_at,n.eventKey
        ));
      }else if(row.operation==="delete"){
        const items=(payload as {notifications?:Array<{id:string;event_key:string}>}).notifications??[];
        for(const item of items){
          statements.push(db.prepare(`INSERT INTO notification_tombstones(event_key,notification_id,reason)
            VALUES (?,?,?) ON CONFLICT(event_key) DO NOTHING`).bind(item.event_key,item.id,(payload as {reason?:string}).reason??"user_delete"));
          statements.push(db.prepare("DELETE FROM sport_notifications WHERE id = ?").bind(item.id));
        }
      }else{
        throw new Error("Unsupported Neon outbox operation: "+row.operation);
      }
      statements.push(db.prepare("INSERT INTO neon_sync_receipts(operation_id) VALUES (?) ON CONFLICT(operation_id) DO NOTHING").bind(row.operation_id));
      await db.batch(statements);
      await sql`UPDATE database_sync_outbox SET status='applied',updated_at=now(),last_error=NULL
        WHERE operation_id=${row.operation_id}`;
      applied++;
    }catch(error){
      const message=String(error).slice(0,1000);
      await sql`UPDATE database_sync_outbox SET status='pending',attempts=attempts+1,last_error=${message},updated_at=now()
        WHERE operation_id=${row.operation_id}`.catch(()=>undefined);
      failed++;
    }
  }
  return {applied,failed};
}

/** TTL cleanup for D1-owned notifications; tombstones and D1 outbox are atomic. */
export async function expireD1Notifications(
  db:D1DatabaseLike, cutoffIso:string, operationIdFor:(key:string)=>Promise<string>
):Promise<number>{
  const rows=await db.prepare("SELECT id,event_key FROM sport_notifications WHERE created_at IS NULL OR trim(created_at)='' OR datetime(created_at) < datetime(?) ORDER BY created_at LIMIT 500")
    .bind(cutoffIso).all<{id:string;event_key:string}>();
  const expired=rows.results??[];
  if(!expired.length)return 0;
  const statements:D1Statement[]=[];
  for(const row of expired){
    const opId=await operationIdFor("sport_notifications|ttl|"+row.event_key);
    const payload=JSON.stringify({notifications:[{id:row.id,event_key:row.event_key}],reason:"ttl_expired"});
    statements.push(db.prepare("INSERT INTO notification_tombstones(event_key,notification_id,reason) VALUES (?,?, 'ttl_expired') ON CONFLICT(event_key) DO NOTHING").bind(row.event_key,row.id));
    statements.push(db.prepare("DELETE FROM sport_notifications WHERE id = ?").bind(row.id));
    statements.push(db.prepare(`INSERT INTO database_sync_journal(operation_id,entity,row_key,operation,payload_json,status,attempts,created_at)
      VALUES (?, 'sport_notifications', ?, 'delete', ?, 'pending', 0, CURRENT_TIMESTAMP)
      ON CONFLICT(operation_id) DO NOTHING`).bind(opId,row.event_key,payload));
  }
  await db.batch(statements);
  return expired.length;
}
