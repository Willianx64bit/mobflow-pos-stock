import { createFileRoute } from "@tanstack/react-router";
import { createHash, randomUUID } from "node:crypto";
import { Buffer } from "node:buffer";
import { DeleteObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { beginAuthenticatedTransaction, jsonError, ApiAuthError } from "@/lib/server/mobflow-auth";
import { releaseTransaction } from "@/lib/server/neon";

type ProductRow = {
  id:string; code:string; name:string; reference:string|null; unit:"un"|"kg";
  price:string; cost:string; stock:string; min_stock:string; category:string|null;
  photo_object_key:string|null; active:boolean; version:string; created_at:string;
  updated_at:string; barcodes?:string[];
};
class ProductApiError extends Error {
  constructor(message:string, readonly status:number, readonly code:string){super(message);}
}
const fail=(message:string,status=400,code="invalid_product"):never=>{throw new ProductApiError(message,status,code);};
const field=(v:unknown,name:string,required=false,max=160):string|null=>{
  if(v===undefined||v===null){if(required)fail("Campo "+name+" obrigatório.");return null;}
  if(typeof v!=="string")fail("Campo "+name+" inválido.");
  const s=(v as string).trim(); if(required&&!s)fail("Campo "+name+" obrigatório.");
  if(s.length>max)fail("Campo "+name+" excede o limite.");
  return s||null;
};
const amount=(v:unknown,name:string,fallback?:number):number=>{
  if(v===undefined&&fallback!==undefined)return fallback;
  const n=typeof v==="number"?v:Number(v);
  const cents=n*100;
  const roundedCents=Math.round(cents);
  // Avoid rejecting valid two-decimal prices because of IEEE-754 floating-point noise.
  // Normalize accepted amounts to exact cents before persisting.
  if(!Number.isFinite(n)||n<0||Math.abs(cents-roundedCents)>1e-7)fail("Valor inválido: "+name+".");
  return roundedCents/100;
};
const qty=(v:unknown,name:string,unit:"un"|"kg",fallback?:number):number=>{
  if(v===undefined&&fallback!==undefined)return fallback;
  const n=typeof v==="number"?v:Number(v),d=unit==="un"?0:3;
  if(!Number.isFinite(n)||n<0||Math.round(n*10**d)!==n*10**d)fail("Quantidade inválida: "+name+".");
  return n;
};
const barcodes=(v:unknown):string[]=>{
  if(v===undefined)return [];
  if(!Array.isArray(v)||v.length>30)fail("Lista de códigos inválida.");
  const values = v as unknown[];
  const a=values.map((x: unknown)=>{if(typeof x!=="string")return fail("Código de barras inválido.");const value=x.trim();if(!value||value.length>80)return fail("Código de barras inválido.");return value;});
  if(new Set(a).size!==a.length)fail("Há códigos repetidos no produto.");
  return a;
};
const canWrite=(i:{role:string;permissions:unknown})=>i.role==="manager"||(Array.isArray(i.permissions)&&i.permissions.includes("Gerência"));
const mapProduct=(r:ProductRow)=>({
  id:r.id,code:r.code,name:r.name,ref:r.reference??undefined,unit:r.unit,
  price:Number(r.price),cost:Number(r.cost),stock:Number(r.stock),minStock:Number(r.min_stock),
  category:r.category??"",photoObjectKey:r.photo_object_key??undefined,active:r.active,
  version:Number(r.version),createdAt:r.created_at,updatedAt:r.updated_at,barcodes:r.barcodes??[],
});
const columns="id,code,name,reference,unit,price::text,cost::text,stock::text,min_stock::text,category,photo_object_key,active,version::text,created_at,updated_at";
type ProductCursorPosition = { createdAt: string; id: string };
function encodeProductCursor(row: { created_at: unknown; id: string }): string {
 const createdAt = typeof row.created_at === "string"
  ? row.created_at
  : row.created_at instanceof Date
   ? row.created_at.toISOString()
   : String(row.created_at ?? "");
 if (!Number.isFinite(Date.parse(createdAt)) || typeof row.id !== "string" || !row.id) {
  throw new ProductApiError("Não foi possível criar o cursor de paginação do catálogo.",500,"invalid_product_cursor");
 }
 // Keep PostgreSQL's textual timestamp precision; converting to JS Date would
 // truncate microseconds and could skip rows created within the same millisecond.
 return "v2."+Buffer.from(JSON.stringify({createdAt,id:row.id}),"utf8").toString("base64url");
}
function decodeProductCursor(cursor: string): ProductCursorPosition | null {
 if (!cursor.startsWith("v2.")) return null;
 try {
  const value=JSON.parse(Buffer.from(cursor.slice(3),"base64url").toString("utf8"));
  if (!value || typeof value.createdAt!=="string" || typeof value.id!=="string" || !value.id || !Number.isFinite(Date.parse(value.createdAt))) {
   fail("Cursor de paginação inválido.",400,"invalid_product_cursor");
  }
  return {createdAt:value.createdAt,id:value.id};
 } catch (error) {
  if (error instanceof ProductApiError) throw error;
  fail("Cursor de paginação inválido.",400,"invalid_product_cursor");
 }
}
async function ready(client:any,requireEvents=false){
 const r=await client.query("SELECT to_regclass('public.products')::text AS p,to_regclass('public.product_barcodes')::text AS b,to_regclass('public.mobflow_sync_events')::text AS e,to_regprocedure('public.mobflow_append_sync_event(uuid,uuid,text,text,text,text,jsonb)')::text AS fn");
 if(!r.rows[0]?.p||!r.rows[0]?.b||(requireEvents&&(!r.rows[0]?.e||!r.rows[0]?.fn)))throw new ProductApiError("O catálogo relacional ainda não foi preparado neste ambiente.",503,"catalog_schema_not_ready");
}
function stableUuid(value:string){
 const b=createHash("sha256").update(value).digest().subarray(0,16);
 b[6]=((b[6] ?? 0)&15)|0x50;b[8]=((b[8] ?? 0)&0x3f)|0x80;
 const h=b.toString("hex");return h.slice(0,8)+"-"+h.slice(8,12)+"-"+h.slice(12,16)+"-"+h.slice(16,20)+"-"+h.slice(20);
}
async function appendCatalogEvent(client:any,tenant:string,actor:string,id:string,version:number,payload:unknown){
 await client.query("SELECT public.mobflow_append_sync_event($1::uuid,$2::uuid,'catalog','automatic','product',$3,$4::jsonb)",[
  randomUUID(),stableUuid(tenant+":catalog:"+id+":"+version),id,JSON.stringify(payload)
 ]);
}
function errorResponse(e:unknown){
 if(e instanceof ProductApiError)return Response.json({ok:false,error:e.message,code:e.code},{status:e.status});
 if(e instanceof ApiAuthError)return jsonError(e);
 const c=typeof e==="object"&&e&&"code" in e?String((e as any).code):"";
 if(c==="23505")return Response.json({ok:false,error:"Código de barras já utilizado nesta empresa.",code:"duplicate_barcode"},{status:409});
 if(c==="42P01"||c==="42501")return Response.json({ok:false,error:"Catálogo indisponível neste ambiente.",code:"catalog_schema_not_ready"},{status:503});
 return jsonError(e);
}
async function getProductsExportSnapshot(request:Request){
 const u=new URL(request.url),raw=u.searchParams.get("limit")??"500";
 if(!/^\\d+$/.test(raw)||Number(raw)<1)return Response.json({ok:false,error:"Limite inválido.",code:"invalid_product_query"},{status:400});
 const limit=Math.min(Number(raw),500),snapshotParam=u.searchParams.get("snapshot")??"begin",verify=u.searchParams.get("verify")==="true",cursor=u.searchParams.get("cursor");
 if(cursor&&cursor.length>160)return Response.json({ok:false,error:"Cursor inválido.",code:"invalid_product_cursor"},{status:400});
 if(snapshotParam!=="begin"&&(!Number.isFinite(Date.parse(snapshotParam))||snapshotParam.length>80))return Response.json({ok:false,error:"Fotografia do catálogo inválida.",code:"invalid_product_snapshot"},{status:400});
 if(verify&&(!cursor===false||snapshotParam==="begin"))return Response.json({ok:false,error:"Conferência inválida.",code:"invalid_product_snapshot"},{status:400});
 let tx:any=null;
 try{
  tx=await beginAuthenticatedTransaction(request);const c=tx.client;await ready(c);
  const snapshotAt=snapshotParam==="begin"
   ? String((await c.query("SELECT transaction_timestamp()::text AS snapshot_at")).rows[0]?.snapshot_at??"")
   : snapshotParam;
  if(!snapshotAt||!Number.isFinite(Date.parse(snapshotAt)))fail("Não foi possível iniciar a fotografia do catálogo.",503,"catalog_snapshot_unavailable");
  const countSql="SELECT COUNT(*)::text AS total FROM public.products p WHERE p.tenant_id=$1 AND p.created_at<=$2::timestamptz AND p.updated_at<=$2::timestamptz";
  if(verify){
   const counted=await c.query(countSql,[tx.identity.accountId,snapshotAt]);
   const verifiedTotal=Number(counted.rows[0]?.total??0);
   if(!Number.isSafeInteger(verifiedTotal)||verifiedTotal<0)fail("A Neon retornou uma contagem inválida.",503,"catalog_count_invalid");
   await releaseTransaction(c,true);tx=null;
   return Response.json({ok:true,snapshotAt,verifiedTotal});
  }
  let total:number|undefined;
  if(snapshotParam==="begin"){
   const counted=await c.query(countSql,[tx.identity.accountId,snapshotAt]);
   total=Number(counted.rows[0]?.total??0);
   if(!Number.isSafeInteger(total)||total<0)fail("A Neon retornou uma contagem inválida.",503,"catalog_count_invalid");
  }
  const cursorPosition=cursor?decodeProductCursor(cursor):null;
  if(cursor&&!cursorPosition)fail("Cursor de exportação inválido.",400,"invalid_product_cursor");
  const result=await c.query(
   "SELECT p.id,p.code,p.name,p.reference,p.unit,p.price::text,p.cost::text,p.stock::text,p.min_stock::text,p.category,p.photo_object_key,p.active,p.version::text,p.created_at::text AS created_at,p.updated_at,COALESCE(array_agg(b.barcode) FILTER(WHERE b.barcode IS NOT NULL),ARRAY[]::text[]) AS barcodes "+
   "FROM public.products p LEFT JOIN public.product_barcodes b ON b.tenant_id=p.tenant_id AND b.product_id=p.id "+
   "WHERE p.tenant_id=$1 AND p.created_at<=$2::timestamptz AND p.updated_at<=$2::timestamptz "+
   "AND ($3::timestamptz IS NULL OR (p.created_at,p.id)>($3::timestamptz,$4::text)) "+
   "GROUP BY p.tenant_id,p.id ORDER BY p.created_at,p.id LIMIT $5",
   [tx.identity.accountId,snapshotAt,cursorPosition?.createdAt??null,cursorPosition?.id??null,limit+1]);
  const more=result.rows.length>limit,rows=result.rows.slice(0,limit);
  await releaseTransaction(c,true);tx=null;
  return Response.json({ok:true,products:rows.map(mapProduct),nextCursor:more?encodeProductCursor(rows[rows.length-1]):null,hasMore:more,snapshotAt,...(total===undefined?{}:{total})});
 }catch(e){if(tx)await releaseTransaction(tx.client,false).catch(()=>{});return errorResponse(e);}
}
async function getProducts(request:Request){
 if(process.env["MOBFLOW_AUTH_PROVIDER"]!=="better-auth")return Response.json({ok:false,error:"O catálogo Neon ainda não está habilitado neste ambiente.",code:"catalog_provider_disabled"},{status:503});
 if(new URL(request.url).searchParams.get("export")==="snapshot")return getProductsExportSnapshot(request);
 // [build-exe] Keep negative-stock export filtering server-side without changing the EXE cursor contract.
 const u=new URL(request.url),raw=u.searchParams.get("limit")??"50";
 if(!/^\d+$/.test(raw)||Number(raw)<1)return Response.json({ok:false,error:"Limite inválido.",code:"invalid_product_query"},{status:400});
 const limit=Math.min(Number(raw),500),cursor=u.searchParams.get("cursor"),q=(u.searchParams.get("q")??"").trim().slice(0,100),barcode=(u.searchParams.get("barcode")??"").trim(),active=u.searchParams.get("active"),projection=u.searchParams.get("projection"),stockFilter=u.searchParams.get("stock");
 let codes:string[]|null=null;
 const rawCodes=u.searchParams.get("codes");
 if(rawCodes!==null){
  try{
   const parsed=JSON.parse(rawCodes);
   if(!Array.isArray(parsed)||parsed.length<1||parsed.length>250||parsed.some((value)=>typeof value!=="string"||!value.trim()||value.trim().length>80))fail("Lista de códigos inválida.",400,"invalid_product_query");
   codes=Array.from(new Set(parsed.map((value:string)=>value.trim())));
  }catch(error){if(error instanceof ProductApiError)throw error;fail("Lista de códigos inválida.",400,"invalid_product_query");}
 }
 const liveOnly=projection==="live";
 if(cursor&&cursor.length>160||active!==null&&active!=="true"&&active!=="false"||projection!==null&&!liveOnly||stockFilter!==null&&stockFilter!=="negative"||(stockFilter!==null&&liveOnly)||barcode.length>80||(liveOnly&&(barcode||codes))||(codes&&barcode))return Response.json({ok:false,error:"Filtro inválido.",code:"invalid_product_query"},{status:400});
 let tx:any=null;
 try{
  tx=await beginAuthenticatedTransaction(request);const c=tx.client;await ready(c);
  let cursorPosition: ProductCursorPosition | null = cursor ? decodeProductCursor(cursor) : null;
  if (cursor && !cursorPosition) {
   // Backward compatibility with an interrupted sync created before v2 cursors.
   const legacy = await c.query("SELECT created_at::text AS created_at,id FROM public.products WHERE tenant_id=$1 AND id=$2",[tx.identity.accountId,cursor]);
   if (!legacy.rows.length) fail("O cursor salvo não existe mais no catálogo. Reinicie a sincronização completa.",409,"stale_product_cursor");
   const date = new Date(legacy.rows[0].created_at);
   if (!Number.isFinite(date.getTime())) fail("O cursor salvo do catálogo é inválido.",409,"stale_product_cursor");
   cursorPosition = {createdAt:String(legacy.rows[0].created_at),id:String(legacy.rows[0].id)};
  }
  const result=liveOnly
   ? await c.query(
      "SELECT p.id,p.price::text,p.stock::text,p.created_at::text AS created_at FROM public.products p "+
      "WHERE p.tenant_id=$1 AND p.active=COALESCE($2::boolean,true) "+
      "AND ($3::text='' OR p.code ILIKE '%'||$3||'%' OR p.name ILIKE '%'||$3||'%' OR p.reference ILIKE '%'||$3||'%' OR p.category ILIKE '%'||$3||'%' OR EXISTS(SELECT 1 FROM public.product_barcodes bx WHERE bx.tenant_id=p.tenant_id AND bx.product_id=p.id AND bx.barcode ILIKE '%'||$3||'%')) "+
      "AND ($4::timestamptz IS NULL OR (p.created_at,p.id)>($4::timestamptz,$5::text)) "+
      "ORDER BY p.created_at,p.id LIMIT $6",
      [tx.identity.accountId,active===null?null:active==="true",q,cursorPosition?.createdAt??null,cursorPosition?.id??null,limit+1])
   : await c.query(
      "SELECT p.id,p.code,p.name,p.reference,p.unit,p.price::text,p.cost::text,p.stock::text,p.min_stock::text,p.category,p.photo_object_key,p.active,p.version::text,p.created_at::text AS created_at,p.updated_at,COALESCE(array_agg(b.barcode) FILTER(WHERE b.barcode IS NOT NULL),ARRAY[]::text[]) AS barcodes "+
      "FROM public.products p LEFT JOIN public.product_barcodes b ON b.tenant_id=p.tenant_id AND b.product_id=p.id "+
      "WHERE p.tenant_id=$1 AND p.active=COALESCE($2::boolean,true) "+
      "AND ($3::text='' OR p.code ILIKE '%'||$3||'%' OR p.name ILIKE '%'||$3||'%' OR p.reference ILIKE '%'||$3||'%' OR p.category ILIKE '%'||$3||'%' OR EXISTS(SELECT 1 FROM public.product_barcodes bx WHERE bx.tenant_id=p.tenant_id AND bx.product_id=p.id AND bx.barcode ILIKE '%'||$3||'%')) "+
      "AND ($4::timestamptz IS NULL OR (p.created_at,p.id)>($4::timestamptz,$5::text)) "+
      "AND ($6::text='' OR p.code=$6 OR EXISTS(SELECT 1 FROM public.product_barcodes exact_b WHERE exact_b.tenant_id=p.tenant_id AND exact_b.product_id=p.id AND exact_b.barcode=$6)) "+
      "AND ($7::text[] IS NULL OR p.code=ANY($7::text[])) "+
      "AND ($9::text IS NULL OR ($9::text='negative' AND p.stock<0)) "+
      "GROUP BY p.tenant_id,p.id ORDER BY p.created_at,p.id LIMIT $8",
      [tx.identity.accountId,active===null?null:active==="true",q,cursorPosition?.createdAt??null,cursorPosition?.id??null,barcode,codes,limit+1,stockFilter]);
  const more=result.rows.length>limit,rows=result.rows.slice(0,limit);
  await releaseTransaction(c,true);tx=null;
  return Response.json({ok:true,products:liveOnly?rows.map((r:any)=>({id:r.id,price:Number(r.price),stock:Number(r.stock)})):rows.map(mapProduct),nextCursor:more?encodeProductCursor(rows[rows.length-1]):null,hasMore:more});
 }catch(e){if(tx)await releaseTransaction(tx.client,false).catch(()=>{});return errorResponse(e);}
}
async function writeProduct(request:Request,method:"POST"|"PATCH"){
 if(process.env["MOBFLOW_AUTH_PROVIDER"]!=="better-auth")return Response.json({ok:false,error:"O catálogo Neon ainda não está habilitado neste ambiente.",code:"catalog_provider_disabled"},{status:503});
 let tx:any=null;
 try{
  const body=await request.json().catch(()=>null);
  if(!body||typeof body!=="object"||Array.isArray(body))fail("Corpo inválido.");
  tx=await beginAuthenticatedTransaction(request);const c=tx.client,i=tx.identity;
  if(!canWrite(i))fail("Somente a Gerência pode cadastrar ou alterar produtos.",403,"permission_denied");
  await ready(c,true);
  if(method==="POST"){
   const id=field(body.id,"id",true,80)!,code=field(body.code,"código",true,80)!,name=field(body.name,"nome",true,160)!;
   const ref=field(body.ref,"referência",false,80),category=field(body.category,"categoria",false,100);
   const unit=body.unit;if(unit!=="un"&&unit!=="kg")fail("Unidade inválida.");
   const price=amount(body.price,"preço"),cost=amount(body.cost,"custo",0),stock=qty(body.stock,"estoque inicial",unit,0),min=qty(body.minStock,"estoque mínimo",unit,0),codes=barcodes(body.barcodes);
   if(stock!==0)fail("O saldo inicial será liberado por uma operação de estoque auditável. Cadastre o produto com estoque zero.",400,"initial_stock_command_required");
   if(body.photo!==undefined||body.photoObjectKey!==undefined)fail("Fotos devem usar o fluxo seguro do R2.",400,"photo_upload_required");
   const prior=await c.query("SELECT "+columns+" FROM public.products WHERE tenant_id=$1 AND id=$2 FOR UPDATE",[i.accountId,id]);
   if(prior.rows.length){
    const p=prior.rows[0],same=p.code===code&&p.name===name&&p.reference===ref&&p.unit===unit&&Number(p.price)===price&&Number(p.cost)===cost&&Number(p.stock)===stock&&Number(p.min_stock)===min&&p.category===category;
    if(!same)fail("ID do produto já utilizado com outros dados.",409,"idempotency_conflict");
    await releaseTransaction(c,true);tx=null;return Response.json({ok:true,product:mapProduct(p),replayed:true});
   }
   const inserted=await c.query("INSERT INTO public.products(tenant_id,id,code,name,reference,unit,price,cost,stock,min_stock,category) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING "+columns,[i.accountId,id,code,name,ref,unit,price,cost,stock,min,category]);
   const insertedProduct=inserted.rows?.[0];
   if(!insertedProduct||insertedProduct.id!==id)fail("O banco não confirmou o ID do produto. Nenhuma confirmação foi enviada ao PDV.",500,"catalog_write_unconfirmed");
   for(let n=0;n<codes.length;n++)await c.query("INSERT INTO public.product_barcodes(tenant_id,id,product_id,barcode,is_primary) VALUES($1,$2,$3,$4,$5)",[i.accountId,id+":barcode:"+n,id,codes[n],n===0]);
   // A product registration is a visible audit event even when its initial stock and monetary values are zero.
   const registrationOperationId="product-registration:"+id;
   await c.query("INSERT INTO public.stock_movements(tenant_id,id,operation_id,operation_type,line_key,product_id,product_code,product_name,unit,quantity,total_value,stock_before,stock_after,delta,operator_profile_id,operator_snapshot,details,occurred_at,idempotency_key) VALUES($1,$2,$3,'registration','1',$4,$5,$6,$7,0,0,0,0,0,$8,$9,'Produto cadastrado',now(),$10)",[
    i.accountId,registrationOperationId+":"+id,registrationOperationId,id,code,name,unit,i.userId,i.displayName||i.username,stableUuid(i.accountId+":product-registration:"+id)
   ]);
   await appendCatalogEvent(c,i.accountId,i.userId,id,1,{operation:"upsert",product:{id,code,name,reference:ref,unit,price,cost,minStock:min,category,active:true,version:1,barcodes:codes}});
   await releaseTransaction(c,true);tx=null;
   return Response.json({ok:true,product:mapProduct({...insertedProduct,barcodes:codes}),replayed:false},{status:201});
  }
  const id=field(body.id,"id",true,80)!,version=Number(body.expectedVersion);
  if(!Number.isSafeInteger(version)||version<1)fail("Versão esperada inválida.");
  const permitted=["code","name","ref","category","unit","price","cost","minStock","active","barcodes"];
  if(Object.keys(body).some(k=>!["id","expectedVersion",...permitted].includes(k)))fail("A edição contém campos não permitidos.");
  const oldResult=await c.query("SELECT "+columns+" FROM public.products WHERE tenant_id=$1 AND id=$2 FOR UPDATE",[i.accountId,id]);
  if(!oldResult.rows.length)fail("Produto não encontrado.",404,"product_not_found");
  const old=oldResult.rows[0];if(Number(old.version)!==version)fail("Produto alterado em outro dispositivo. Atualize e tente novamente.",409,"version_conflict");
  const unit=body.unit===undefined?old.unit:body.unit;if(unit!=="un"&&unit!=="kg")fail("Unidade inválida.");
  const values=[
   body.code===undefined?old.code:field(body.code,"código",true,80)!,body.name===undefined?old.name:field(body.name,"nome",true,160)!,
   body.ref===undefined?old.reference:field(body.ref,"referência",false,80),
   body.category===undefined?old.category:field(body.category,"categoria",false,100),
   unit,amount(body.price,"preço",Number(old.price)),amount(body.cost,"custo",Number(old.cost)),
   qty(body.minStock,"estoque mínimo",unit,Number(old.min_stock)),
   body.active===undefined?old.active:body.active
  ];
  if(typeof values[8]!=="boolean")fail("Situação inválida.");
  const upd=await c.query("UPDATE public.products SET code=$3,name=$4,reference=$5,category=$6,unit=$7,price=$8,cost=$9,min_stock=$10,active=$11,version=version+1,updated_at=now() WHERE tenant_id=$1 AND id=$2 AND version=$12 RETURNING "+columns,[i.accountId,id,...values,version]);
  if(!upd.rows.length)fail("Produto alterado em outro dispositivo.",409,"version_conflict");
  if(body.barcodes!==undefined){
   const codes=barcodes(body.barcodes);await c.query("DELETE FROM public.product_barcodes WHERE tenant_id=$1 AND product_id=$2",[i.accountId,id]);
   for(let n=0;n<codes.length;n++)await c.query("INSERT INTO public.product_barcodes(tenant_id,id,product_id,barcode,is_primary) VALUES($1,$2,$3,$4,$5)",[i.accountId,id+":barcode:"+n,id,codes[n],n===0]);
  }
  const b=await c.query("SELECT barcode FROM public.product_barcodes WHERE tenant_id=$1 AND product_id=$2 ORDER BY is_primary DESC,created_at",[i.accountId,id]);
  await appendCatalogEvent(c,i.accountId,i.userId,id,Number(upd.rows[0].version),{operation:"upsert",product:{id,code:values[0],name:values[1],reference:values[2],unit:values[4],price:values[5],cost:values[6],minStock:values[7],category:values[3],active:values[8],version:Number(upd.rows[0].version),barcodes:b.rows.map((x:any)=>x.barcode)}});
  // Status flips are small automatic catalog events; product metadata stays manual-only.
  if(old.active!==values[8]){
   const statusProduct=mapProduct({...upd.rows[0],barcodes:b.rows.map((x:any)=>x.barcode)});
   await c.query("SELECT public.mobflow_append_sync_event($1::uuid,$2::uuid,'catalog','automatic','product',$3,$4::jsonb)",[randomUUID(),stableUuid(i.accountId+":catalog-status:"+id+":"+statusProduct.version),id,JSON.stringify({operation:"upsert",product:statusProduct})]);
  }
  // Product metadata stays manual, but an existing product price is a compact automatic event.
  if(Number(old.price)!==values[5]) await c.query("SELECT public.mobflow_append_sync_event($1::uuid,$2::uuid,'price','automatic','product',$3,$4::jsonb)",[randomUUID(),randomUUID(),id,JSON.stringify({price:values[5]})]);
  await releaseTransaction(c,true);tx=null;return Response.json({ok:true,product:mapProduct({...upd.rows[0],barcodes:b.rows.map((x:any)=>x.barcode)})});
 }catch(e){if(tx)await releaseTransaction(tx.client,false).catch(()=>{});return errorResponse(e);}
}
async function writeProductsBatch(request:Request){
 // A single Neon transaction applies the validated batch atomically.
 if(process.env["MOBFLOW_AUTH_PROVIDER"]!=="better-auth")return Response.json({ok:false,error:"Catálogo Neon indisponível.",code:"catalog_provider_disabled"},{status:503});
 let tx:any=null;
 try{
  const body=await request.json().catch(()=>null);
  if(!body||!Array.isArray(body.items)||!body.items.length||body.items.length>100)fail("Lote inválido (máximo 100 produtos).");
  const items=body.items as any[],codes:string[]=[],ids:string[]=[],seen=new Set<string>();
  for(const x of items){
   const code=field(x?.code,"código",true,80)!;field(x?.name,"nome",true,160);
   if(seen.has(code))fail("Código repetido no lote: "+code);seen.add(code);
   codes.push(code);ids.push(field(x?.id,"id",true,80)!);
   if(x.expectedVersion!==undefined&&(!Number.isSafeInteger(Number(x.expectedVersion))||Number(x.expectedVersion)<1))fail("Versão esperada inválida.");
  }
  tx=await beginAuthenticatedTransaction(request);const c=tx.client,i=tx.identity;
  if(!canWrite(i))fail("Somente a Gerência pode importar produtos.",403,"permission_denied");
  await ready(c,true);
  const locked=await c.query("SELECT "+columns+" FROM public.products p WHERE p.tenant_id=$1 AND (p.code=ANY($2::text[]) OR p.id=ANY($3::text[]) OR EXISTS(SELECT 1 FROM public.product_barcodes b WHERE b.tenant_id=p.tenant_id AND b.product_id=p.id AND b.barcode=ANY($2::text[]))) FOR UPDATE",[i.accountId,codes,ids]);
  const byId=new Map<string,any>(locked.rows.map((p:any)=>[p.id,p]));
  const aliasesById=new Map<string,string[]>();
  if(locked.rows.length){
   const aliases=await c.query("SELECT product_id,barcode FROM public.product_barcodes WHERE tenant_id=$1 AND product_id=ANY($2::text[]) ORDER BY product_id,is_primary DESC,created_at",[i.accountId,locked.rows.map((p:any)=>p.id)]);
   for(const b of aliases.rows){const list=aliasesById.get(String(b.product_id))??[];list.push(String(b.barcode));aliasesById.set(String(b.product_id),list);}
  }
  const codeToProduct=new Map<string,any>();
  for(const p of locked.rows){codeToProduct.set(p.code,p);for(const code of aliasesById.get(p.id)??[])codeToProduct.set(code,p);}
  const updates:any[]=[],newProducts:any[]=[],newAliases:any[]=[],replayed=new Map<string,any>(),usedIds=new Set<string>();
  for(let n=0;n<items.length;n++){
   const x=items[n],code=codes[n]!,name=field(x.name,"nome",true,160)!;
   const byCode=codeToProduct.get(code),byIdRow=byId.get(ids[n]!);
   if(byCode&&byIdRow&&byCode.id!==byIdRow.id)fail("O produto mudou no catálogo. Atualize e tente novamente.",409,"version_conflict");
   const existing=byCode??byIdRow;
   if(existing){
    const aliases=aliasesById.get(existing.id)??[];
    if(existing.id===ids[n]&&existing.code!==code&&!aliases.includes(code))fail("ID do produto já utilizado com outro código.",409,"idempotency_conflict");
    if(usedIds.has(existing.id))fail("Mais de um código da planilha aponta para o mesmo produto: "+code+".",409,"duplicate_product_reference");
    usedIds.add(existing.id);
    if(x.expectedVersion!==undefined&&Number(existing.version)!==Number(x.expectedVersion)&&existing.name!==name)fail("Produto "+code+" foi alterado em outro dispositivo.",409,"version_conflict");
    if(x.expectedVersion!==undefined&&Number(existing.version)!==Number(x.expectedVersion)&&existing.name===name&&(code===existing.code||aliases.includes(code))){
     replayed.set(code,mapProduct({...existing,barcodes:aliases}));continue;
    }
    updates.push({id:existing.id,name,expected_version:Number(existing.version),code});
    if(code!==existing.code&&!aliases.includes(code))newAliases.push({id:existing.id+":barcode:"+aliases.length,product_id:existing.id,barcode:code});
   }else{
    if(usedIds.has(ids[n]!))fail("ID repetido no lote.");usedIds.add(ids[n]!);
    newProducts.push({id:ids[n],code,name});
   }
  }
  const updatedRows=updates.length?await c.query(
   "UPDATE public.products p SET name=x.name,version=p.version+1,updated_at=now() FROM jsonb_to_recordset($2::jsonb) AS x(id text,name text,expected_version bigint) WHERE p.tenant_id=$1 AND p.id=x.id AND p.version=x.expected_version RETURNING "+qualifiedColumns,
   [i.accountId,JSON.stringify(updates)]
  ): {rows:[]};
  if(updatedRows.rows.length!==updates.length)fail("Um ou mais produtos foram alterados em outro dispositivo.",409,"version_conflict");
  const insertedRows=newProducts.length?await c.query(
   "INSERT INTO public.products(tenant_id,id,code,name,reference,unit,price,cost,stock,min_stock,category) SELECT $1,x.id,x.code,x.name,NULL,'un',0,0,0,0,'Geral' FROM jsonb_to_recordset($2::jsonb) AS x(id text,code text,name text) RETURNING "+columns,
   [i.accountId,JSON.stringify(newProducts)]
  ): {rows:[]};
  if(insertedRows.rows.length!==newProducts.length)fail("O banco não confirmou todos os produtos do lote.",500,"catalog_write_unconfirmed");
  if(newAliases.length)await c.query(
   "INSERT INTO public.product_barcodes(tenant_id,id,product_id,barcode,is_primary) SELECT $1,x.id,x.product_id,x.barcode,false FROM jsonb_to_recordset($2::jsonb) AS x(id text,product_id text,barcode text)",
   [i.accountId,JSON.stringify(newAliases)]
  );
  const movements=newProducts.map((p:any)=>{const op="product-registration:"+p.id;return {id:op+":"+p.id,operation_id:op,product_id:p.id,code:p.code,name:p.name,idempotency_key:stableUuid(i.accountId+":product-registration:"+p.id)};});
  if(movements.length)await c.query(
   "INSERT INTO public.stock_movements(tenant_id,id,operation_id,operation_type,line_key,product_id,product_code,product_name,unit,quantity,total_value,stock_before,stock_after,delta,operator_profile_id,operator_snapshot,details,occurred_at,idempotency_key) SELECT $1,x.id,x.operation_id,'registration','1',x.product_id,x.code,x.name,'un',0,0,0,0,0,$2,$3,'Produto cadastrado',now(),x.idempotency_key FROM jsonb_to_recordset($4::jsonb) AS x(id text,operation_id text,product_id text,code text,name text,idempotency_key uuid)",
   [i.accountId,i.userId,i.displayName||i.username,JSON.stringify(movements)]
  );
  const resultByCode=new Map<string,any>();
  for(const [code,p] of replayed)resultByCode.set(code,p);
  const updatedById=new Map<string,any>(updatedRows.rows.map((p:any)=>[p.id,p]));
  const eventRows:any[]=[];
  for(const update of updates){
   const row=updatedById.get(update.id);if(!row)continue;
   const aliases=[...(aliasesById.get(update.id)??[])];
   for(const alias of newAliases)if(alias.product_id===update.id)aliases.push(alias.barcode);
   const product=mapProduct({...row,barcodes:aliases});resultByCode.set(update.code,product);
   eventRows.push({event_id:randomUUID(),idempotency_key:stableUuid(i.accountId+":catalog:"+row.id+":"+Number(row.version)),entity_id:row.id,payload:{operation:"upsert",product}});
  }
  for(const row of insertedRows.rows){
   const product=mapProduct({...row,barcodes:[]});resultByCode.set(row.code,product);
   eventRows.push({event_id:randomUUID(),idempotency_key:stableUuid(i.accountId+":catalog:"+row.id+":"+Number(row.version)),entity_id:row.id,payload:{operation:"upsert",product}});
  }
  if(eventRows.length)await c.query(
   "SELECT public.mobflow_append_sync_event(x.event_id::uuid,x.idempotency_key::uuid,'catalog','manual','product',x.entity_id,x.payload) FROM jsonb_to_recordset($1::jsonb) AS x(event_id text,idempotency_key text,entity_id text,payload jsonb)",
   [JSON.stringify(eventRows)]
  );
  const products=items.map((_:any,n:number)=>resultByCode.get(codes[n]!));
  if(products.some((p:any)=>!p))fail("Não foi possível confirmar todos os produtos.",500,"catalog_write_unconfirmed");
  await releaseTransaction(c,true);tx=null;
  return Response.json({ok:true,products,processed:products.length,created:insertedRows.rows.length,updated:updatedRows.rows.length});
 }catch(e){if(tx)await releaseTransaction(tx.client,false).catch(()=>{});return errorResponse(e);}
}
function r2Client(){
 const account=process.env["CLOUDFLARE_R2_ACCOUNT_ID"],access=process.env["CLOUDFLARE_R2_ACCESS_KEY_ID"],secret=process.env["CLOUDFLARE_R2_SECRET_ACCESS_KEY"];
 const bucket=process.env["CLOUDFLARE_R2_BUCKET_NAME"];
 if(!account||!access||!secret||!bucket)throw new Error("R2 não configurado.");
 return {client:new S3Client({region:"auto",endpoint:`https://${account}.r2.cloudflarestorage.com`,credentials:{accessKeyId:access,secretAccessKey:secret}}),bucket};
}
async function deleteProduct(request:Request){
 if(process.env["MOBFLOW_AUTH_PROVIDER"]!=="better-auth")return Response.json({ok:false,error:"O catálogo Neon ainda não está habilitado neste ambiente.",code:"catalog_provider_disabled"},{status:503});
 let tx:any=null;
 try{
  const body=await request.json().catch(()=>null);
  if(!body||typeof body!=="object"||Array.isArray(body))fail("Corpo inválido.");
  const id=field(body.id,"id",true,80)!;
  tx=await beginAuthenticatedTransaction(request);const c=tx.client,i=tx.identity;
  if(!canWrite(i))fail("Somente a Gerência pode excluir produtos.",403,"permission_denied");
  await ready(c,true);
  const locked=await c.query("SELECT "+columns+" FROM public.products WHERE tenant_id=$1 AND id=$2 FOR UPDATE",[i.accountId,id]);
  if(!locked.rows.length)fail("Produto não encontrado.",404,"product_not_found");
  const current=locked.rows[0],stock=Number(current.stock);
  if(!Number.isFinite(stock))fail("Não foi possível confirmar o estoque no Neon. Exclusão bloqueada.",409,"stock_unconfirmed");
  if(stock>0)fail("Este produto não pode ser excluído porque ainda possui estoque acima de zero.",409,"product_has_stock");
  if(current.active){
   const deletedVersion=Number(current.version)+1;
   await appendCatalogEvent(c,i.accountId,i.userId,id,deletedVersion,{operation:"delete",productId:id,version:deletedVersion});
   // Archive only; preserve all sales and stock-movement references/history.
   const archived=await c.query("UPDATE public.products SET active=false,version=version+1,updated_at=now() WHERE tenant_id=$1 AND id=$2 AND active=true AND version=$3 RETURNING id",[i.accountId,id,current.version]);
   if(!archived.rows.length)fail("O produto foi alterado em outro dispositivo. Atualize e tente novamente.",409,"version_conflict");
  }
  const photoKey=current.photo_object_key as string|null;
  await releaseTransaction(c,true);tx=null;
  if(!photoKey)return Response.json({ok:true,deletedId:id,stockAtDeletion:stock,archived:true,photoCleanup:"not_needed"});
  // The archived row retaining photo_object_key is the durable cleanup-pending
  // marker. A retry can safely repeat DeleteObject (R2 deletion is idempotent).
  let storage:{client:S3Client;bucket:string};
  try{
   if(!photoKey.startsWith(`tenants/${i.accountId}/products/${id}/`))throw new Error("Chave de foto fora do escopo do produto.");
   storage=r2Client();
   await storage.client.send(new DeleteObjectCommand({Bucket:storage.bucket,Key:photoKey}));
  }catch(e){
   console.error("[MobFlow product R2 cleanup pending]",e instanceof Error?e.message:"unknown");
   return Response.json({ok:false,archived:true,deletedId:id,photoCleanup:"pending",error:"Produto arquivado, mas a foto ainda não teve sua remoção confirmada no R2. Tente novamente para concluir."},{status:503});
  }
  // Clear the DB pointer and publish the delta only after R2 confirms deletion.
  tx=await beginAuthenticatedTransaction(request);
  const db=tx.client;
  const cleared=await db.query("UPDATE public.products SET photo_object_key=NULL,version=version+1,updated_at=now() WHERE tenant_id=$1 AND id=$2 AND active=false AND photo_object_key=$3 RETURNING version",[i.accountId,id,photoKey]);
  if(cleared.rows.length){
   const version=Number(cleared.rows[0].version);
   await db.query("SELECT public.mobflow_append_sync_event($1::uuid,$2::uuid,'catalog','manual','product',$3,$4::jsonb)",[randomUUID(),randomUUID(),id,JSON.stringify({operation:"photo_removed",productId:id,photoObjectKey:null,version})]);
  }
  await releaseTransaction(db,true);tx=null;
  return Response.json({ok:true,deletedId:id,stockAtDeletion:stock,archived:true,photoCleanup:"confirmed"});
 }catch(e){if(tx)await releaseTransaction(tx.client,false).catch(()=>{});return errorResponse(e);}
}
export const Route=createFileRoute("/api/mobflow/products")({server:{handlers:{
 GET:({request})=>getProducts(request),POST:({request})=>request.clone().json().then((body:any)=>Array.isArray(body?.items)?writeProductsBatch(request):writeProduct(request,"POST")).catch(()=>writeProduct(request,"POST")),PATCH:({request})=>writeProduct(request,"PATCH"),DELETE:({request})=>deleteProduct(request)
}}});
