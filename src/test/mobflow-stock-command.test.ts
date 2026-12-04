import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
const {client,beginAuthenticatedTransaction,releaseTransaction}=vi.hoisted(()=>{const query=vi.fn();const client={query,release:vi.fn()};return{client,beginAuthenticatedTransaction:vi.fn(),releaseTransaction:vi.fn(async()=>undefined)};});
vi.mock("@/lib/server/mobflow-auth",()=>({beginAuthenticatedTransaction,jsonError:(e:unknown)=>Response.json({error:String(e)},{status:500})}));
vi.mock("@/lib/server/neon",()=>({releaseTransaction}));
import {handleMobFlowStock} from "@/routes/api/mobflow/stock";
const USER="6c47eaac-2abf-4cd6-b614-24e27077bdf6",ACCOUNT="9c47eaac-2abf-4cd6-b614-24e27077bdf6",KEY="7c47eaac-2abf-4cd6-b614-24e27077bdf6";
const req=(body:Record<string,unknown>)=>new Request("https://mobflow.test/api/mobflow/stock",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
describe("Neon stock commands",()=>{
 const old=process.env["MOBFLOW_AUTH_PROVIDER"];
 beforeEach(()=>{vi.clearAllMocks();process.env["MOBFLOW_AUTH_PROVIDER"]="better-auth";client.query.mockImplementation(async(sql:string)=>{
  if(sql.includes("to_regclass"))return{rows:[{products:"products",ledger:"stock_movements",events:"mobflow_sync_events",append_fn:"fn"}]};
  if(sql.includes("FROM public.stock_movements WHERE tenant_id=$1 AND operation_id"))return{rows:[]};
  if(sql.includes("FROM public.products"))return{rows:[{id:"p1",code:"SKU",name:"Produto",unit:"un",cost:"4",price:"10",stock:"10",active:true}]};
  if(sql.includes("UPDATE public.products"))return{rowCount:1,rows:[]};
  if(sql.includes("UPDATE public.mobflow_sync_counters"))return{rowCount:100,rows:[{last_sequence:100}]};
  if(sql.includes("UPDATE public.app_state"))return{rowCount:1,rows:[]};
  if(sql.includes("stockTransfers"))return{rowCount:1,rows:[]};return{rows:[]};
 });beginAuthenticatedTransaction.mockResolvedValue({client,identity:{userId:USER,accountId:ACCOUNT,role:"manager",username:"gerente",displayName:"Gerente",permissions:[]}});});
 afterEach(()=>{if(old===undefined)delete process.env["MOBFLOW_AUTH_PROVIDER"];else process.env["MOBFLOW_AUTH_PROVIDER"]=old;});
 it("applies an entry with stock and ledger in one commit",async()=>{
  const res=await handleMobFlowStock(req({operationId:"op-entry",idempotencyKey:KEY,operationType:"entry",reason:"Compra",items:[{productId:"p1",quantity:5}]}));
  const body=await res.json();expect(res.status).toBe(201);expect(body.operation.items[0]).toMatchObject({stockBefore:10,stockAfter:15,delta:5});
  expect(client.query.mock.calls.some(c=>String(c[0]).includes("UPDATE public.products"))).toBe(true);
  expect(client.query.mock.calls.some(c=>String(c[0]).includes("INSERT INTO public.stock_movements"))).toBe(true);
  expect(releaseTransaction).toHaveBeenCalledWith(client,true);
 });
 it("stores the complete writeoff in the tenant snapshot, not in a large sync event",async()=>{
  const res=await handleMobFlowStock(req({operationId:"op-writeoff",idempotencyKey:KEY,operationType:"writeoff",reason:"Doação",donationDestination:"Instituição",number:"NF: 00010",costMode:"media",items:[{productId:"p1",quantity:2}]}));
  expect(res.status).toBe(201);
  const snapshotCall=client.query.mock.calls.find(c=>String(c[0]).includes("UPDATE public.app_state SET state=jsonb_set")&&String(c[0]).includes("stockWriteoffs"));
  expect(snapshotCall).toBeTruthy();
  const saved=JSON.parse(String(snapshotCall?.[1]?.[1]))[0];
  expect(saved).toMatchObject({id:"op-writeoff",reason:"Doação",costMode:"media",donationDestination:"Instituição",number:"NF: 00010"});
  expect(saved.items[0]).toMatchObject({unitCost:7,totalCost:14,previousStock:10,newStock:8});
  expect(client.query.mock.calls.some(c=>String(c[0]).includes("'stock_writeoff'"))).toBe(false);
 });
 it("persists the DANFE on the existing writeoff without touching stock again",async()=>{
  const res=await handleMobFlowStock(req({action:"attach_writeoff_document",operationId:"op-writeoff",document:{id:"op-writeoff",accessKey:"1234567890"}}));
  expect(res.status).toBe(200);
  expect(client.query.mock.calls.some(c=>String(c[0]).includes("jsonb_build_object('accessKey'"))).toBe(true);
  expect(client.query.mock.calls.some(c=>String(c[0]).includes("UPDATE public.products"))).toBe(false);
  expect(releaseTransaction).toHaveBeenCalledWith(client,true);
 });
 it("allows a writeoff to reduce stock below zero and records the exact balance",async()=>{
  const res=await handleMobFlowStock(req({operationId:"op-loss-negative",idempotencyKey:KEY,operationType:"writeoff",reason:"Perda",costMode:"compra",items:[{productId:"p1",quantity:12}]}));
  const body=await res.json();
  expect(res.status).toBe(201);
  expect(body.operation.items[0]).toMatchObject({stockBefore:10,stockAfter:-2,delta:-12});
  const update=client.query.mock.calls.find(c=>String(c[0]).includes("UPDATE public.products"));
  const updateRows=JSON.parse(String(update?.[1]?.[1]));
  expect(update?.[1]?.[0]).toBe(ACCOUNT);
  expect(updateRows[0]).toMatchObject({product_id:"p1",stock_before:10,stock_after:-2});
  const movement=client.query.mock.calls.find(c=>String(c[0]).includes("INSERT INTO public.stock_movements"));
  const ledgerRows=JSON.parse(String(movement?.[1]?.[8]));
  expect(ledgerRows[0]).toMatchObject({product_id:"p1",stock_before:10,stock_after:-2,delta:-12});
  expect(releaseTransaction).toHaveBeenCalledWith(client,true);
 });
 it("allows a transfer to reduce stock below zero and publishes the negative balance incrementally",async()=>{
  const res=await handleMobFlowStock(req({operationId:"op-transfer-negative",idempotencyKey:KEY,operationType:"transfer",reason:"Transferência",destinationName:"Cliente",costMode:"media",items:[{productId:"p1",quantity:12}]}));
  const body=await res.json();
  expect(res.status).toBe(201);
  expect(body.operation.items[0]).toMatchObject({stockBefore:10,stockAfter:-2,delta:-12});
  const eventBatch=client.query.mock.calls.find(c=>String(c[0]).includes("INSERT INTO public.mobflow_sync_events"));
  expect(eventBatch).toBeTruthy();
  const eventRows=JSON.parse(String(eventBatch?.[1]?.[3]));
  expect(eventRows[0]).toMatchObject({delivery_mode:"automatic",entity_type:"product",payload:{stockBefore:10,stockAfter:-2,delta:-12}});
  expect(eventRows[eventRows.length-1].payload).toMatchObject({itemCount:1,operationType:"transfer"});
  expect(releaseTransaction).toHaveBeenCalledWith(client,true);
 });

 it("writes compact synchronization events for large inventory batches",async()=>{
  const res=await handleMobFlowStock(req({operationId:"op-large-count",idempotencyKey:KEY,operationType:"adjustment",reason:"Balanço",items:[{productId:"p1",quantity:15,mode:"set"}]}));
  expect(res.status).toBe(201);
  const eventBatch=client.query.mock.calls.find(c=>String(c[0]).includes("INSERT INTO public.mobflow_sync_events"));
  expect(eventBatch).toBeTruthy();
  const rows=JSON.parse(String(eventBatch?.[1]?.[3]));
  expect(rows).toHaveLength(2);
  expect(rows[0].payload).toMatchObject({operationType:"adjustment",stockAfter:15,mode:"definir"});
  expect(rows[1].payload).toMatchObject({itemCount:1,operationType:"adjustment"});
  expect(Buffer.byteLength(JSON.stringify(rows[1].payload),"utf8")).toBeLessThan(131072);
  const historyWrite=client.query.mock.calls.find(c=>String(c[0]).includes("UPDATE public.app_state SET state=jsonb_set")&&String(c[0]).includes("stockAdjustments"));
  expect(historyWrite).toBeTruthy();
  const savedAdjustment=JSON.parse(String(historyWrite?.[1]?.[1]))[0];
  expect(savedAdjustment).toMatchObject({id:"op-large-count",reason:"Balanço",operator:"Gerente"});
  expect(savedAdjustment.items[0]).toMatchObject({productId:"p1",mode:"definir",quantity:15,previousStock:10,newStock:15});
  expect(client.query.mock.calls.filter(c=>String(c[0]).includes("UPDATE public.products"))).toHaveLength(1);
  expect(client.query.mock.calls.filter(c=>String(c[0]).includes("INSERT INTO public.stock_movements"))).toHaveLength(1);
 });
 it("processes a 499-product writeoff in one set-based Neon transaction",async()=>{
  const items=Array.from({length:499},(_,index)=>({productId:`p${index+1}`,quantity:1}));
  client.query.mockImplementation(async(sql:string,values?:unknown[])=>{
   if(sql.includes("to_regclass"))return{rows:[{products:"products",ledger:"stock_movements",events:"mobflow_sync_events",append_fn:"fn"}]};
   if(sql.includes("FROM public.stock_movements WHERE tenant_id=$1 AND operation_id"))return{rows:[]};
   if(sql.includes("FROM public.products")){
    const ids=Array.isArray(values?.[1])?values[1] as string[]:[];
    return{rows:ids.map(id=>({id,code:`SKU-${id}`,name:`Produto ${id}`,unit:"un",cost:"4",price:"10",stock:"10",active:true}))};
   }
   if(sql.includes("UPDATE public.products")){
    const rows=JSON.parse(String(values?.[1]??"[]")) as unknown[];
    return{rowCount:rows.length,rows:[]};
   }
   if(sql.includes("UPDATE public.mobflow_sync_counters"))return{rowCount:1,rows:[{last_sequence:500}]};
   if(sql.includes("INSERT INTO public.stock_movements"))return{rowCount:499,rows:[]};
   if(sql.includes("INSERT INTO public.mobflow_sync_events"))return{rowCount:500,rows:[]};
   return{rows:[],rowCount:1};
  });
  const res=await handleMobFlowStock(req({operationId:"op-writeoff-499",idempotencyKey:KEY,operationType:"writeoff",reason:"Perda",costMode:"compra",items}));
  const body=await res.json();
  expect(res.status).toBe(201);
  expect(body.operation.items).toHaveLength(499);
  expect(client.query.mock.calls.filter(c=>String(c[0]).includes("UPDATE public.products"))).toHaveLength(1);
  expect(client.query.mock.calls.filter(c=>String(c[0]).includes("INSERT INTO public.stock_movements"))).toHaveLength(1);
  expect(client.query.mock.calls.filter(c=>String(c[0]).includes("INSERT INTO public.mobflow_sync_events"))).toHaveLength(1);
  const historyWrite=client.query.mock.calls.find(c=>String(c[0]).includes("UPDATE public.app_state SET state=jsonb_set")&&String(c[0]).includes("stockWriteoffs"));
  expect(historyWrite).toBeTruthy();
  expect(JSON.parse(String(historyWrite?.[1]?.[1]))[0].items).toHaveLength(499);
  const eventBatch=client.query.mock.calls.find(c=>String(c[0]).includes("INSERT INTO public.mobflow_sync_events"));
  const syncRows=JSON.parse(String(eventBatch?.[1]?.[3]));
  expect(syncRows.at(-1)).toMatchObject({entity_type:"stock_writeoff",payload:{itemCount:499,operationType:"writeoff",snapshotAvailable:true}});
  expect(Buffer.byteLength(JSON.stringify(syncRows.at(-1).payload),"utf8")).toBeLessThan(131072);
  expect(releaseTransaction).toHaveBeenCalledWith(client,true);
 });
 it("processes a 499-product transfer in one set-based Neon transaction",async()=>{
  const items=Array.from({length:499},(_,index)=>({productId:`p${index+1}`,quantity:1}));
  client.query.mockImplementation(async(sql:string,values?:unknown[])=>{
   if(sql.includes("to_regclass"))return{rows:[{products:"products",ledger:"stock_movements",events:"mobflow_sync_events",append_fn:"fn"}]};
   if(sql.includes("FROM public.stock_movements WHERE tenant_id=$1 AND operation_id"))return{rows:[]};
   if(sql.includes("FROM public.products")){
    const ids=Array.isArray(values?.[1])?values[1] as string[]:[];
    return{rows:ids.map(id=>({id,code:`SKU-${id}`,name:`Produto ${id}`,unit:"un",cost:"4",price:"10",stock:"10",active:true}))};
   }
   if(sql.includes("UPDATE public.products")){
    const rows=JSON.parse(String(values?.[1]??"[]")) as unknown[];
    return{rowCount:rows.length,rows:[]};
   }
   if(sql.includes("UPDATE public.mobflow_sync_counters"))return{rowCount:1,rows:[{last_sequence:500}]};
   if(sql.includes("INSERT INTO public.stock_movements"))return{rowCount:499,rows:[]};
   if(sql.includes("INSERT INTO public.mobflow_sync_events"))return{rowCount:500,rows:[]};
   if(sql.includes("stockTransfers"))return{rowCount:1,rows:[]};
   return{rows:[],rowCount:1};
  });
  const res=await handleMobFlowStock(req({operationId:"op-transfer-499",idempotencyKey:KEY,operationType:"transfer",reason:"Transferência",destinationName:"Cliente",costMode:"compra",items}));
  const body=await res.json();
  expect(res.status).toBe(201);
  expect(body.operation.items).toHaveLength(499);
  expect(client.query.mock.calls.filter(c=>String(c[0]).includes("UPDATE public.products"))).toHaveLength(1);
  expect(client.query.mock.calls.filter(c=>String(c[0]).includes("INSERT INTO public.stock_movements"))).toHaveLength(1);
  expect(client.query.mock.calls.filter(c=>String(c[0]).includes("INSERT INTO public.mobflow_sync_events"))).toHaveLength(1);
  expect(releaseTransaction).toHaveBeenCalledWith(client,true);
 });
 it("rejects a negative quantity in a stock adjustment",async()=>{
  const res=await handleMobFlowStock(req({operationId:"op-negative-count",idempotencyKey:KEY,operationType:"adjustment",reason:"Balanço",items:[{productId:"p1",quantity:-1,mode:"set"}]}));
  expect(res.status).toBe(400);
  expect(client.query.mock.calls.some(c=>String(c[0]).includes("UPDATE public.products"))).toBe(false);
 });

 it("records an external transfer and redacts private destination details from its event",async()=>{
  const res=await handleMobFlowStock(req({operationId:"op-transfer",idempotencyKey:KEY,operationType:"transfer",reason:"Transferência",destinationName:"Cliente de destino",destinationDocument:"12345678900",destinationPhone:"15999999999",destinationStreet:"Rua Teste",costMode:"media",items:[{productId:"p1",quantity:2}]}));
  expect(res.status).toBe(201);
  expect(client.query.mock.calls.some(c=>String(c[0]).includes("UPDATE public.products"))).toBe(true);
  expect(client.query.mock.calls.some(c=>String(c[0]).includes("INSERT INTO public.stock_movements"))).toBe(true);
  expect(client.query.mock.calls.some(c=>String(c[0]).includes("stockTransfers"))).toBe(true);
  const eventCall=client.query.mock.calls.find(c=>String(c[0]).includes("'stock_transfer'"));
  expect(eventCall).toBeTruthy();
  const payload=JSON.parse(String(eventCall?.[1]?.[3]));
  expect(payload.stockOperation.destinationName).toBe("Cliente de destino");
  expect(JSON.stringify(payload)).not.toContain("12345678900");
  expect(JSON.stringify(payload)).not.toContain("15999999999");
 });
 it("replays the same operation without applying stock twice",async()=>{
  client.query.mockImplementation(async(sql:string)=>{
   if(sql.includes("to_regclass"))return{rows:[{products:"products",ledger:"stock_movements",events:"mobflow_sync_events",append_fn:"fn"}]};
   if(sql.includes("FROM public.stock_movements WHERE tenant_id=$1 AND operation_id"))return{rows:[{operation_id:"op-entry",operation_type:"entry",product_id:"p1",quantity:"5",delta:"5",stock_before:"10",details:"Compra",idempotency_key:"bdb989b2-0f0a-5b37-8149-00911f6eb6f4"}]};
   return{rows:[]};
  });
  const res=await handleMobFlowStock(req({operationId:"op-entry",idempotencyKey:KEY,operationType:"entry",reason:"Compra",items:[{productId:"p1",quantity:5}]}));
  expect(res.status).toBe(200);expect((await res.json()).replayed).toBe(true);
  expect(client.query.mock.calls.some(c=>String(c[0]).includes("UPDATE public.products"))).toBe(false);
 });
});
