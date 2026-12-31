// Supabase with the service key, and the encrypted WhatsApp login kept there.
import crypto from 'node:crypto';
import {initAuthCreds,BufferJSON,proto} from 'baileys';

const env=name=>{const v=process.env[name];if(!v)throw Error(name+' is not set');return v;};
export async function db(path,{method='GET',body,prefer}={}){
 const key=env('SUPABASE_SERVICE_KEY');
 const r=await fetch(env('SUPABASE_URL').replace(/\/+$/,'')+'/rest/v1/'+path,{method,headers:{apikey:key,Authorization:'Bearer '+key,'Content-Type':'application/json',...(prefer?{Prefer:prefer}:{})},body:body&&JSON.stringify(body),signal:AbortSignal.timeout(15000)});
 const text=await r.text();
 if(!r.ok)throw Error('Database '+r.status+' '+text.slice(0,200));
 return text?JSON.parse(text):null;
}
const secret=()=>{const k=Buffer.from(env('SESSION_KEY'),'base64');if(k.length!==32)throw Error('SESSION_KEY must be 32 bytes in base64');return k;};
// AES-256-GCM; the cafe and the entry name are bound in, so a row cannot be moved to another cafe.
export function seal(text,label){const iv=crypto.randomBytes(12),c=crypto.createCipheriv('aes-256-gcm',secret(),iv);c.setAAD(Buffer.from(label));const out=Buffer.concat([c.update(text,'utf8'),c.final()]);return Buffer.concat([iv,c.getAuthTag(),out]).toString('base64');}
export function open(value,label){const b=Buffer.from(value,'base64'),d=crypto.createDecipheriv('aes-256-gcm',secret(),b.subarray(0,12));d.setAAD(Buffer.from(label));d.setAuthTag(b.subarray(12,28));return Buffer.concat([d.update(b.subarray(28)),d.final()]).toString('utf8');}

export const dropAuth=shop=>db('wa_auth?shop_id=eq.'+shop,{method:'DELETE'});
export async function useDbAuth(shop){
 const label=key=>shop+'/'+key,quoted=keys=>'in.('+keys.map(k=>'"'+encodeURIComponent(k)+'"').join(',')+')';
 const read=async keys=>{const rows=await db('wa_auth?shop_id=eq.'+shop+'&key='+quoted(keys)+'&select=key,value');return new Map(rows.map(r=>[r.key,JSON.parse(open(r.value,label(r.key)),BufferJSON.reviver)]));};
 const write=async(entries)=>{
  const save=entries.filter(([,v])=>v),gone=entries.filter(([,v])=>!v).map(([k])=>k);
  if(save.length)await db('wa_auth?on_conflict=shop_id,key',{method:'POST',prefer:'resolution=merge-duplicates',body:save.map(([key,v])=>({shop_id:shop,key,value:seal(JSON.stringify(v,BufferJSON.replacer),label(key))}))});
  if(gone.length)await db('wa_auth?shop_id=eq.'+shop+'&key='+quoted(gone),{method:'DELETE'});
 };
 const creds=(await read(['creds'])).get('creds')||initAuthCreds();
 return {
  state:{creds,keys:{
   get:async(type,ids)=>{const found={};for(let i=0;i<ids.length;i+=50){const part=ids.slice(i,i+50),rows=await read(part.map(id=>type+':'+id));for(const id of part){let v=rows.get(type+':'+id);if(v&&type==='app-state-sync-key')v=proto.Message.AppStateSyncKeyData.fromObject(v);if(v)found[id]=v;}}return found;},
   set:async data=>{const entries=Object.entries(data).flatMap(([type,items])=>Object.entries(items).map(([id,v])=>[type+':'+id,v]));for(let i=0;i<entries.length;i+=100)await write(entries.slice(i,i+100));}
  }},
  saveCreds:()=>write([['creds',creds]])
 };
}
