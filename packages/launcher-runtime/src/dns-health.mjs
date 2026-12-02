import { randomInt } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { createConnection } from 'node:net';

function readName(buffer,start){
  let position=start,end,labels=[],seen=new Set(),size=0;
  while(position<buffer.length){
    if(seen.has(position))throw new Error('DNS name pointer cycle');seen.add(position);
    const length=buffer[position++];
    if(length===0)return {name:labels.join('.').toLowerCase(),end:end??position};
    if((length&0xc0)===0xc0){
      if(position>=buffer.length)throw new Error('DNS pointer truncated');
      const pointer=((length&0x3f)<<8)|buffer[position++];
      if(pointer>=buffer.length)throw new Error('DNS pointer outside packet');
      end??=position;position=pointer;continue;
    }
    if(length>63||position+length>buffer.length)throw new Error('Invalid DNS label');
    size+=length+1;if(size>254)throw new Error('DNS name too long');
    const label=buffer.subarray(position,position+length);if(label.some(byte=>byte<33||byte>126))throw new Error('DNS name is not ASCII');
    labels.push(label.toString('ascii'));position+=length;
  }
  throw new Error('DNS name truncated');
}
export function validateDnsAnswer(buffer,id,address,expectedName){
  if(!Buffer.isBuffer(buffer)||buffer.length<12||buffer.length>65535||buffer.readUInt16BE(0)!==id||(buffer.readUInt16BE(2)&0xfecf)!==0x8400||buffer.readUInt16BE(4)!==1)throw new Error('DNS must return a successful nonrecursive authoritative response');
  const question=readName(buffer,12),name=expectedName?.toLowerCase()??question.name;
  let offset=question.end;
  if(question.name!==name||offset+4>buffer.length||buffer.readUInt16BE(offset)!==1||buffer.readUInt16BE(offset+2)!==1)throw new Error('DNS question does not match');
  offset+=4;let found=false;
  const answers=buffer.readUInt16BE(6),total=answers+buffer.readUInt16BE(8)+buffer.readUInt16BE(10);
  for(let i=0;i<total;i++){
    const owner=readName(buffer,offset);offset=owner.end;
    if(offset+10>buffer.length)throw new Error('DNS answer truncated');
    const type=buffer.readUInt16BE(offset),klass=buffer.readUInt16BE(offset+2),length=buffer.readUInt16BE(offset+8);offset+=10;
    if(offset+length>buffer.length)throw new Error('DNS record truncated');
    if(i<answers&&owner.name===name&&type===1&&klass===1){
      if(length!==4||[...buffer.subarray(offset,offset+4)].join('.')!==address)throw new Error('DNS answer has an unexpected address');
      found=true;
    }
    offset+=length;
  }
  if(offset!==buffer.length||!found)throw new Error('DNS did not return the configured Internal address');
  return true;
}
async function probe(host,port,name,protocol,signal){
  const id=randomInt(65536),header=Buffer.alloc(12);header.writeUInt16BE(id);header.writeUInt16BE(0x0100,2);header.writeUInt16BE(1,4);
  const question=Buffer.concat([...name.split('.').map(label=>Buffer.concat([Buffer.from([label.length]),Buffer.from(label)])),Buffer.from([0,0,1,0,1])]);
  const request=Buffer.concat([header,question]);
  return new Promise((resolve,reject)=>{
    let socket,done=false,timer;
    const finish=(error,data)=>{if(done)return;done=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);try{protocol==='tcp'?socket?.destroy():socket?.close();}catch{}if(error){reject(error);return;}try{validateDnsAnswer(data,id,host,name);resolve(true);}catch(error){reject(error);}};
    const abort=()=>finish(new Error('DNS check cancelled'));
    signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted){abort();return;}
    timer=setTimeout(()=>finish(new Error('DNS check timed out')),2000);
    try{if(protocol==='udp'){
      socket=createSocket('udp4');socket.once('error',error=>finish(error));socket.once('message',data=>finish(null,data));
      socket.bind(0,host,()=>{if(done)return;try{socket.connect(port,host,()=>{if(done)return;socket.send(request,error=>{if(error)finish(error);});});}catch(error){finish(error);}});
    }else{
      const length=Buffer.alloc(2);length.writeUInt16BE(request.length);let accumulated=Buffer.alloc(0);
      socket=createConnection({host,port,localAddress:host},()=>{if(!done)socket.write(Buffer.concat([length,request]));});
      socket.once('error',error=>finish(error));socket.once('end',()=>{if(!done)finish(new Error('DNS TCP reply truncated'));});
      socket.once('close',()=>{if(!done)finish(new Error('DNS TCP connection closed'));});
      socket.on('data',data=>{if(done)return;accumulated=Buffer.concat([accumulated,data]);if(accumulated.length>65537){finish(new Error('DNS TCP reply too large'));return;}if(accumulated.length>=2&&accumulated.length>=2+accumulated.readUInt16BE(0))finish(null,accumulated.subarray(2,2+accumulated.readUInt16BE(0)));});
    }}catch(error){finish(error);}
  });
}
export async function dnsHealth(profile,signal){
  const controller=new AbortController(),abort=()=>controller.abort();
  signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
  const checks=['udp','tcp'].map(protocol=>probe(profile.network.internalAddress,profile.internal.ports.dns,`launcher.${profile.access.dns.zone}`,protocol,controller.signal));
  try{await Promise.all(checks);return true;}
  finally{controller.abort();await Promise.allSettled(checks);signal?.removeEventListener('abort',abort);}
}
