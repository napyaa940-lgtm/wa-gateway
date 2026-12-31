// CafeCrust WhatsApp gateway: one WhatsApp link per cafe, and the bill queue of the cafes on this server.
// Messages are never read or stored: only the login (encrypted) and the bills waiting to go.
import http from 'node:http';
import crypto from 'node:crypto';
import makeWASocket,{DisconnectReason,makeCacheableSignalKeyStore,Browsers} from 'baileys';
import pino from 'pino';
import {db,useDbAuth,dropAuth} from './db.mjs';
import {createOtp} from './otp.mjs';

const port=Number(process.env.PORT)||3000,serverId=process.env.SERVER_ID||'s1',logger=pino({level:process.env.LOG_LEVEL||'silent'});
const links=new Map(); // shop → {sock,status,number,qr,tries,waiters}
// ROLE=otp: this server only sends our own login codes, from one number kept under this fixed id.
const otpRole=process.env.ROLE==='otp',OTP_ID='00000000-0000-4000-8000-0000000000ff';
const otp=otpRole?createOtp({getLink:()=>links.get(OTP_ID),token:process.env.OTP_SEND_TOKEN}):null;
const now=()=>new Date().toISOString();
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const view=link=>({status:link?.status||'disconnected',number:link?.number||null,qr:link?.qr||null});
function set(shop,link,status){
 link.status=status;for(const done of link.waiters.splice(0))done();
 db('wa_sessions?shop_id=eq.'+shop,{method:'PATCH',body:{status,number:link.number||null,updated_at:now()}}).catch(e=>console.warn('status not saved',e.message));
}
const changed=(link,ms)=>new Promise(done=>{link.waiters.push(done);setTimeout(done,ms);});

async function connect(shop){
 let link=links.get(shop);
 if(!link){link={status:'connecting',waiters:[],tries:0};links.set(shop,link);}
 const {state,saveCreds}=await useDbAuth(shop);
 const sock=makeWASocket({auth:{creds:state.creds,keys:makeCacheableSignalKeyStore(state.keys,logger)},logger,browser:Browsers.ubuntu('CafeCrust'),
  // Kept light: no old chats, no history, not shown as online.
  syncFullHistory:false,shouldSyncHistoryMessage:()=>false,markOnlineOnConnect:false,generateHighQualityLinkPreview:false,emitOwnEvents:false,fireInitQueries:false,
  shouldIgnoreJid:jid=>/@(g\.us|broadcast|newsletter)$/.test(jid)});
 link.sock=sock;link.registered=!!state.creds.me;
 sock.ev.on('creds.update',()=>saveCreds().catch(e=>console.warn('login not saved',e.message)));
 sock.ev.on('connection.update',async({connection,lastDisconnect,qr})=>{
  if(link.sock!==sock)return;
  if(qr){const {default:QRCode}=await import('qrcode');link.qr=await QRCode.toDataURL(qr,{margin:1,width:360});set(shop,link,'scan');}
  if(connection==='open'){link.qr=null;link.tries=0;link.registered=true;link.number=sock.user?.id?.split(/[:@]/)[0]||null;set(shop,link,'connected');console.log('connected',shop.slice(0,8));}
  if(connection==='close'){
   const code=lastDisconnect?.error?.output?.statusCode;link.qr=null;console.log('closed',shop.slice(0,8),code);
   if(code===DisconnectReason.loggedOut){await dropAuth(shop).catch(()=>{});link.number=null;set(shop,link,'disconnected');links.delete(shop);return;}
   // Opened somewhere else, or a QR nobody scanned: stop, do not fight or loop.
   if(code===DisconnectReason.connectionReplaced||(!state.creds.me&&code!==DisconnectReason.restartRequired)){set(shop,link,'disconnected');links.delete(shop);return;}
   set(shop,link,'connecting');
   const delay=code===DisconnectReason.restartRequired?0:Math.min(60000,2000*2**link.tries++);
   setTimeout(()=>{if(links.get(shop)===link&&link.sock===sock)connect(shop).catch(e=>console.warn('reconnect failed',e.message));},delay);
  }
 });
 return link;
}
async function start(shop,phone){
 let link=links.get(shop);
 if(link?.status==='connected')return view(link);
 // A try that failed half way leaves no socket behind: start again from nothing.
 if(!link||!link.sock||link.status==='disconnected'){links.delete(shop);try{link=await connect(shop);}catch(error){links.delete(shop);throw error;}await changed(link,20000);}
 else if(!link.qr)await changed(link,15000);
 // With one phone only, its own screen cannot be scanned: WhatsApp gives a code to type instead.
 if(phone&&!link.registered&&link.sock)return {status:'code',code:await link.sock.requestPairingCode(phone)};
 return view(link);
}
async function logout(shop){
 const link=links.get(shop);links.delete(shop);
 if(link?.sock){const sock=link.sock;link.sock=null;await sock.logout().catch(()=>{});sock.end(undefined);}
 await dropAuth(shop);
}

const patch=(id,body,filter='')=>db('wa_jobs?id=eq.'+id+filter,{method:'PATCH',prefer:'return=representation',body:{...body,updated_at:now()}});
// A number looked up once is remembered, so the next bill to the same guest skips the question to WhatsApp.
const known=new Map();
async function jidOf(sock,number){
 if(known.has(number))return known.get(number);
 const [found]=await sock.onWhatsApp(number);if(!found?.exists)return null;
 if(known.size>=300)known.delete(known.keys().next().value);
 known.set(number,found.jid);return found.jid;
}
async function send(job){
 const [mine]=await patch(job.id,{status:'sending',attempts:job.attempts+1},'&status=eq.waiting');if(!mine)return false;
 const link=links.get(mine.shop_id);let sending=false;
 try{
  const jid=await jidOf(link.sock,mine.to_number);
  if(!jid){await patch(mine.id,{status:'failed',error:'This number is not on WhatsApp.',pdf:null});return false;}
  sending=true;
  // With a file it is a bill; without one it is the owner's own message.
  await link.sock.sendMessage(jid,mine.pdf?{document:Buffer.from(mine.pdf,'base64'),mimetype:'application/pdf',fileName:mine.file_name,caption:mine.caption}:{text:mine.caption});
  await patch(mine.id,{status:'sent',pdf:null,error:null,to_number:'••••'+mine.to_number.slice(-4)});
 }catch(error){
  console.warn('send failed',mine.id,error.message);
  // Once it may have left, it is never sent again by itself: the cafe checks WhatsApp.
  if(sending)await patch(mine.id,{status:'check',error:'Not confirmed. Check WhatsApp before sending again.',pdf:null});
  else if(mine.attempts>=5)await patch(mine.id,{status:'failed',error:'Could not send.',pdf:null});
  else await patch(mine.id,{status:'waiting',next_try:new Date(Date.now()+mine.attempts*30000).toISOString()});
 }
 return sending;
}
// Each cafe has its own line, so one cafe's bills never wait behind another's. The first goes at once;
// only a bill that follows closely is held a moment, as a person would.
const busy=new Set(),again=new Set(),lastSent=new Map();
async function drain(shop){
 if(busy.has(shop)){again.add(shop);return;}
 busy.add(shop);
 try{
  do{
   again.delete(shop);
   for(let jobs;links.get(shop)?.status==='connected'&&(jobs=await db('wa_jobs?status=eq.waiting&next_try=lte.'+now()+'&shop_id=eq.'+shop+'&order=id&limit=10')).length;){
    for(const job of jobs){
     if(links.get(shop)?.status!=='connected')break;
     const gap=(lastSent.get(shop)||0)+2000+Math.random()*1500-Date.now();if(gap>0)await wait(gap);
     if(await send(job))lastSent.set(shop,Date.now());
    }
   }
  }while(again.has(shop));
 }catch(error){console.warn('queue:',error.message);}
 finally{busy.delete(shop);}
}
function run(){for(const [shop,link] of links)if(link.status==='connected')drain(shop);}
async function tidy(){
 const before=ms=>new Date(Date.now()-ms).toISOString();
 await db('wa_jobs?status=eq.sending&updated_at=lt.'+before(120000),{method:'PATCH',body:{status:'check',error:'Not confirmed. Check WhatsApp before sending again.',pdf:null}});
 // A bill that could not go for a day is not sent late by surprise.
 await db('wa_jobs?status=eq.waiting&updated_at=lt.'+before(86400000),{method:'PATCH',body:{status:'failed',error:'WhatsApp was not connected.',pdf:null}});
 await db('wa_jobs?updated_at=lt.'+before(30*86400000),{method:'DELETE'});
}

const same=(a,b)=>{const h=v=>crypto.createHash('sha256').update(String(v)).digest();return crypto.timingSafeEqual(h(a),h(b));};
const started=Date.now();
http.createServer(async(req,res)=>{
 const reply=(status,data)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(data));};
 try{
  const path=req.url.split('?')[0];
  if(path==='/'||path==='/health')return reply(200,{ok:true,service:'cafecrust-wa',upSeconds:Math.round((Date.now()-started)/1000),linked:[...links.values()].filter(l=>l.status==='connected').length,memoryMB:Math.round(process.memoryUsage().rss/1048576)});
  if(otp&&req.method==='GET'&&path==='/get-status')return reply(...otp.status(new URL(req.url,'http://x').searchParams.get('jId')));
  if(otp&&req.method==='POST'&&path==='/send-otp'){
   let text='';for await(const part of req){text+=part;if(text.length>8000)return reply(413,{error:'invalid_request'});}
   let body;try{body=JSON.parse(text||'{}');}catch{return reply(400,{error:'invalid_request'});}
   return reply(...await otp.send({authorization:req.headers.authorization,body,jId:new URL(req.url,'http://x').searchParams.get('jId')??undefined}));
  }
  if(!process.env.GATEWAY_KEY||!same(req.headers['x-gateway-key']||'',process.env.GATEWAY_KEY))return reply(401,{error:'Not allowed'});
  if(req.method==='POST'&&path==='/run'){run();return reply(200,{ok:true});}
  const match=path.match(/^\/sessions\/([0-9a-f-]{36})(\/start|\/logout)?$/);if(!match)return reply(404,{error:'Not found'});
  const [,shop,action]=match;
  if(otpRole!==(shop===OTP_ID))return reply(403,{error:'Not for this server'});
  if(req.method==='GET'&&!action)return reply(200,view(links.get(shop)));
  if(req.method==='POST'&&action==='/logout'){await logout(shop);return reply(200,{ok:true});}
  if(req.method==='POST'&&action==='/start'){const parts=[];for await(const part of req){parts.push(part);if(parts.length>20)break;}const body=JSON.parse(Buffer.concat(parts).toString()||'{}');return reply(200,await start(shop,String(body.phone||'').replace(/\D/g,'')));}
  reply(404,{error:'Not found'});
 }catch(error){console.warn('request failed',error.message);reply(500,{error:'WhatsApp server error'});}
}).listen(port,'0.0.0.0',async()=>{
 console.log('cafecrust-wa '+serverId+' on '+port);
 if(otpRole){try{if((await useDbAuth(OTP_ID)).state.creds.me)await connect(OTP_ID);}catch(error){console.warn('start-up:',error.message);}return;}
 // After a restart or sleep, link again every cafe of this server that was linked.
 try{await tidy();for(const row of await db('wa_sessions?server_id=eq.'+serverId+'&status=in.(connected,connecting)&select=shop_id')){await connect(row.shop_id).catch(e=>console.warn('restore failed',e.message));await wait(1500);}}
 catch(error){console.warn('start-up:',error.message);}
 setInterval(run,15000);setInterval(()=>tidy().catch(()=>{}),3600000);
});
