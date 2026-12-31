// OTP sender mode (ROLE=otp): our own number, same /send-otp and /get-status shape as the old phone gateway,
// so the apps that call it only change their address and token. Numbers and messages are never stored or logged.
import crypto from 'node:crypto';

const digest=v=>crypto.createHash('sha256').update(String(v)).digest();
const TTL=5*60000;
export function createOtp({getLink,token,waitMs=8000,now=Date.now}){
 const jobs=new Map(),recent=new Map();
 const tidy=()=>{for(const [id,job] of jobs)if(now()-job.at>TTL*2)jobs.delete(id);for(const [k,list] of recent){const live=list.filter(t=>now()-t<600000);live.length?recent.set(k,live):recent.delete(k);}};
 const allowed=(key,max,span)=>{const list=(recent.get(key)||[]).filter(t=>now()-t<span);if(list.length>=max)return false;list.push(now());recent.set(key,list);return true;};
 const view=job=>({jobId:job.id,status:job.status,...(job.error&&{error:job.error})});
 const answer=job=>[job.status==='done'?200:job.status==='queued'?202:job.error==='not_on_whatsapp'?422:503,view(job)];
 async function deliver(job,sock,number,message){
  try{
   const [found]=await sock.onWhatsApp(number.slice(1));
   if(!found?.exists){job.status='failed';job.error='not_on_whatsapp';return;}
   await sock.sendMessage(found.jid,{text:message});job.status='done';
  }catch{job.status='failed';job.error='dispatch_failed';console.warn('otp not sent');}
 }
 return {
  async send({authorization,body,jId}){
   if(!token||!crypto.timingSafeEqual(digest(authorization||''),digest('Bearer '+token)))return [401,{error:'unauthorized'}];
   const {number,message,channel}=body||{},id=String(jId??body?.jobId??'');
   if(!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id))return [400,{error:'invalid_job_id'}];
   const phone=typeof number==='string'?number.trim():'';
   // "sms" from an older caller goes by WhatsApp too.
   if(!/^\+[1-9][0-9]{6,14}$/.test(phone)||typeof message!=='string'||!message.trim()||message.length>1000||!['sms','whatsapp'].includes(channel))return [400,{error:'invalid_job'}];
   tidy();
   const print=digest(JSON.stringify([phone,message])).toString('hex'),old=jobs.get(id);
   if(old)return old.print===print?answer(old):[409,{error:'job_id_conflict'}];
   const link=getLink();
   if(link?.status!=='connected')return [503,{jobId:id,status:'failed',error:'whatsapp_not_connected'}];
   // A limit on one number and on all together, so a leaked token cannot get the number blocked.
   if(!allowed('n:'+digest(phone).toString('hex'),5,600000)||!allowed('all',30,60000))return [429,{error:'too_many_requests'}];
   const job={id,print,status:'queued',at:now()};jobs.set(id,job);
   const sending=deliver(job,link.sock,phone,message);
   await Promise.race([sending,new Promise(r=>setTimeout(r,waitMs).unref?.())]);
   return answer(job);
  },
  status(jId){const job=jobs.get(String(jId||''));return job?[job.status==='queued'?202:200,job.status==='queued'?{jobId:job.id,pending:true}:view(job)]:[404,{error:'job_not_found'}];}
 };
}
