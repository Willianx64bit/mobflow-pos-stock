import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const { client, beginAuthenticatedTransaction, releaseTransaction } = vi.hoisted(() => ({
  client: { query: vi.fn() },
  beginAuthenticatedTransaction: vi.fn(),
  releaseTransaction: vi.fn(async (_client: unknown, _commit: boolean) => undefined),
}));
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: (path: string) => (config: unknown) => ({ path, ...(config as object) }),
}));
vi.mock("@/lib/server/mobflow-auth", () => ({
  beginAuthenticatedTransaction,
  ApiAuthError: class ApiAuthError extends Error {},
  jsonError: () => Response.json({ ok:false, code:"internal_error" }, { status:500 }),
}));
vi.mock("@/lib/server/neon", () => ({ releaseTransaction }));
import { Route } from "@/routes/api/mobflow/products";
const handlers=(Route as any).server.handlers;
const TENANT="9c47eaac-2abf-4cd6-b614-24e27077bdf6";
const ready={rows:[{p:"products",b:"product_barcodes",e:"mobflow_sync_events",fn:"mobflow_append_sync_event"}]};
const product={id:"p1",code:"001",name:"Arroz",reference:null,unit:"un",price:"10.00",cost:"7.00",stock:"5.000",min_stock:"1.000",category:"Mercearia",photo_object_key:null,active:true,version:"1",created_at:"2026-11-08T10:00:00Z",updated_at:"2026-11-08T10:00:00Z"};
function req(method:string,body?:unknown,url="https://mobflow.test/api/mobflow/products"){
 return new Request(url,{method,headers:{"content-type":"application/json"},...(body===undefined?{}:{body:JSON.stringify(body)})});
}
describe("Neon product catalog API",()=>{
 const provider=process.env["MOBFLOW_AUTH_PROVIDER"];
 beforeEach(()=>{
  vi.clearAllMocks();process.env["MOBFLOW_AUTH_PROVIDER"]="better-auth";
  beginAuthenticatedTransaction.mockResolvedValue({client,identity:{userId:TENANT,accountId:TENANT,role:"manager",permissions:["Gerência"]}});
  client.query.mockReset();
  client.query.mockResolvedValue(ready);
 });
 afterEach(()=>{
  if(provider===undefined)delete process.env["MOBFLOW_AUTH_PROVIDER"];else process.env["MOBFLOW_AUTH_PROVIDER"]=provider;
 });
 it("lists products scoped to the authenticated tenant",async()=>{
  client.query.mockResolvedValueOnce(ready).mockResolvedValueOnce({rows:[product]});
  const response=await handlers.GET({request:req("GET")});
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ok:true,products:[{id:"p1",name:"Arroz",stock:5}]});
  expect(client.query.mock.calls[1]?.[1]?.[0]).toBe(TENANT);
 });
 it("uses an opaque immutable cursor and returns the last product as cursor",async()=>{
  const cursor="v2."+Buffer.from(JSON.stringify({createdAt:"2026-11-08T10:00:00.000Z",id:"p0"})).toString("base64url");
  const expectedNext="v2."+Buffer.from(JSON.stringify({createdAt:"2026-11-08T10:00:00Z",id:"p1"})).toString("base64url");
  client.query.mockResolvedValueOnce(ready).mockResolvedValueOnce({rows:[product,{...product,id:"p2",name:"Feijão"}]});
  const response=await handlers.GET({request:req("GET",undefined,"https://mobflow.test/api/mobflow/products?limit=1&cursor="+encodeURIComponent(cursor))});
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ok:true,products:[{id:"p1"}],hasMore:true,nextCursor:expectedNext});
  const [sql,params]=client.query.mock.calls[1] ?? [];
  expect(String(sql)).toContain("(p.created_at,p.id)>($4::timestamptz,$5::text)");
  expect(String(sql)).toContain("ORDER BY p.created_at,p.id LIMIT $8");
  expect(params).toEqual([TENANT,null,"","2026-11-08T10:00:00.000Z","p0","",null,2,null]);
 });
 it("resolves legacy product-ID cursors from interrupted older syncs",async()=>{
  client.query.mockResolvedValueOnce(ready)
   .mockResolvedValueOnce({rows:[{created_at:"2026-11-07T00:00:00.000Z",id:"legacy-p0"}]})
   .mockResolvedValueOnce({rows:[product]});
  const response=await handlers.GET({request:req("GET",undefined,"https://mobflow.test/api/mobflow/products?limit=10&cursor=legacy-p0")});
  expect(response.status).toBe(200);
  expect(client.query.mock.calls[1]?.[0]).toContain("SELECT created_at::text AS created_at,id");
  expect(client.query.mock.calls[2]?.[1]).toEqual([TENANT,null,"","2026-11-07T00:00:00.000Z","legacy-p0","",null,11,null]);
 });
 it("looks up a scanned barcode exactly instead of relying on a capped substring search",async()=>{
  client.query.mockResolvedValueOnce(ready).mockResolvedValueOnce({rows:[{...product,barcodes:["7890001"]}]});
  const response=await handlers.GET({request:req("GET",undefined,"https://mobflow.test/api/mobflow/products?barcode=7890001&limit=1")});
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ok:true,products:[{id:"p1",barcodes:["7890001"]}]});
  const [sql,params]=client.query.mock.calls[1] ?? [];
  expect(String(sql)).toContain("p.code=$6");
  expect(String(sql)).toContain("exact_b.barcode=$6");
  expect(params).toEqual([TENANT,null,"",null,null,"7890001",null,2,null]);
 });
 it("filters negative stock in Neon before paginating export results",async()=>{
  client.query.mockResolvedValueOnce(ready).mockResolvedValueOnce({rows:[{...product,stock:"-2.000"}]});
  const response=await handlers.GET({request:req("GET",undefined,"https://mobflow.test/api/mobflow/products?stock=negative&limit=100")});
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ok:true,products:[{id:"p1",stock:-2}]});
  const [sql,params]=client.query.mock.calls[1] ?? [];
  expect(String(sql)).toContain("p.stock<0");
  expect(params).toEqual([TENANT,null,"",null,null,"",null,101,"negative"]);
 });
 it("returns only compact price and stock fields for realtime refreshes",async()=>{
  client.query.mockResolvedValueOnce(ready).mockResolvedValueOnce({rows:[{id:"p1",price:"12.50",stock:"8.000"}]});
  const response=await handlers.GET({request:req("GET",undefined,"https://mobflow.test/api/mobflow/products?projection=live&limit=100")});
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ok:true,products:[{id:"p1",price:12.5,stock:8}]});
  expect(client.query.mock.calls[1]?.[0]).toContain("SELECT p.id,p.price::text,p.stock::text");
  expect(client.query.mock.calls[1]?.[0]).not.toContain("p.cost");
  expect(client.query.mock.calls[1]?.[0]).not.toContain("photo_object_key");
  expect(client.query.mock.calls[1]?.[0]).not.toContain("LEFT JOIN public.product_barcodes");
 });
 it("refuses catalog writes from users without Gerência",async()=>{
  beginAuthenticatedTransaction.mockResolvedValueOnce({client,identity:{userId:"u1",accountId:TENANT,role:"pdv",permissions:["PDV","Operações"]}});
  const response=await handlers.POST({request:req("POST",{id:"p1",code:"001",name:"Arroz",unit:"un",price:10})});
  expect(response.status).toBe(403);
  expect(client.query).not.toHaveBeenCalled();
 });
 it("creates product and its barcode in the same transaction",async()=>{
  client.query.mockResolvedValueOnce(ready).mockResolvedValueOnce({rows:[]}).mockResolvedValueOnce({rows:[product]}).mockResolvedValueOnce({rows:[]}).mockResolvedValueOnce({rows:[]});
  const response=await handlers.POST({request:req("POST",{id:"p1",code:"001",name:"Arroz",unit:"un",price:10,stock:0,barcodes:["7890001"]})});
  expect(response.status).toBe(201);
  expect(await response.json()).toMatchObject({ok:true,product:{id:"p1",name:"Arroz"}});
  expect(client.query.mock.calls.some(c=>String(c[0]).includes("INSERT INTO public.products"))).toBe(true);
  expect(client.query.mock.calls.some(c=>String(c[0]).includes("INSERT INTO public.product_barcodes"))).toBe(true);
  const registration=client.query.mock.calls.find(c=>String(c[0]).includes("INSERT INTO public.stock_movements"));
  expect(registration).toBeDefined();
  expect(String(registration?.[0])).toContain("'Produto cadastrado'");
  expect(String(registration?.[0])).toContain("'registration'");
  expect(client.query.mock.calls.some(c=>String(c[0]).includes("mobflow_append_sync_event"))).toBe(true);
  expect(releaseTransaction).toHaveBeenCalledWith(client,true);
 });
 it("rolls back when Neon does not return the inserted product ID",async()=>{
  client.query.mockResolvedValueOnce(ready).mockResolvedValueOnce({rows:[]}).mockResolvedValueOnce({rows:[]});
  const response=await handlers.POST({request:req("POST",{id:"p-missing",code:"009",name:"Produto sem retorno",unit:"un",price:5,stock:0})});
  expect(response.status).toBe(500);
  expect(await response.json()).toMatchObject({ok:false,code:"catalog_write_unconfirmed"});
  expect(releaseTransaction).toHaveBeenCalledWith(client,false);
  expect(client.query.mock.calls.some(c=>String(c[0]).startsWith("SELECT public.mobflow_append_sync_event"))).toBe(false);
 });
 it("rejects invalid unit and negative price",async()=>{
  const badUnit=await handlers.POST({request:req("POST",{id:"p2",code:"002",name:"Feijão",unit:"cx",price:5})});
  expect(badUnit.status).toBe(400);
  const badPrice=await handlers.POST({request:req("POST",{id:"p3",code:"003",name:"Feijão",unit:"un",price:-1})});
  expect(badPrice.status).toBe(400);
 });
 it("rejects stock edits through the catalog endpoint",async()=>{
  client.query.mockResolvedValueOnce(ready).mockResolvedValueOnce({rows:[product]});
  const response=await handlers.PATCH({request:req("PATCH",{id:"p1",expectedVersion:1,stock:99})});
  expect(response.status).toBe(400);
  expect(client.query.mock.calls.some(c=>String(c[0]).startsWith("UPDATE public.products"))).toBe(false);
 });
 it("publishes active/inactive changes as automatic catalog events",async()=>{
  const disabled={...product,active:false,version:"2"};
  client.query.mockResolvedValueOnce(ready).mockResolvedValueOnce({rows:[product]}).mockResolvedValueOnce({rows:[disabled]}).mockResolvedValueOnce({rows:[]}).mockResolvedValueOnce({rows:[]}).mockResolvedValueOnce({rows:[]});
  const response=await handlers.PATCH({request:req("PATCH",{id:"p1",expectedVersion:1,active:false})});
  expect(response.status).toBe(200);
  const update=client.query.mock.calls.find(c=>String(c[0]).startsWith("UPDATE public.products"));
  expect(update?.[1]).toEqual([TENANT,"p1","001","Arroz",null,"Mercearia","un",10,7,1,false,1]);
  const statusEvent=client.query.mock.calls.find(c=>String(c[0]).includes("'catalog','automatic','product'"));
  expect(statusEvent).toBeDefined();
  expect(JSON.parse(String(statusEvent?.[1]?.[3]))).toMatchObject({operation:"upsert",product:{id:"p1",active:false,version:2}});
 });
 it("blocks deletion of an inactive product while stock is still positive",async()=>{
  client.query.mockResolvedValueOnce(ready).mockResolvedValueOnce({rows:[{...product,active:false,stock:"2.000"}]});
  const response=await handlers.DELETE({request:req("DELETE",{id:"p1"})});
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ok:false,code:"product_has_stock"});
  expect(client.query.mock.calls.some(c=>String(c[0]).startsWith("UPDATE public.products"))).toBe(false);
  expect(releaseTransaction).toHaveBeenCalledWith(client,false);
 });
 it("returns version conflict instead of overwriting a concurrent edit",async()=>{
  client.query.mockResolvedValueOnce(ready).mockResolvedValueOnce({rows:[{...product,version:"2"}]});
  const response=await handlers.PATCH({request:req("PATCH",{id:"p1",expectedVersion:1,price:12})});
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({code:"version_conflict"});
 });
});
