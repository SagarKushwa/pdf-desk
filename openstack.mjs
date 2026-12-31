// The engine loses a little of its stack on every error it reports and stops after about a thousand. Its stack
// pointer (its only changeable global) is added to the exports, so the worker can put it back after each job.
export function openStack(b){
  const uleb=(n)=>{const o=[];do{let x=n&127;n>>>=7;if(n)x|=128;o.push(x)}while(n);return Buffer.from(o)};
  let p=8;const read=()=>{let r=0,s=0,x;do{x=b[p++];r|=(x&127)<<s;s+=7}while(x&128);return r>>>0},out=[b.subarray(0,8)];let done=false,one=false;
  while(p<b.length){const at=p,id=b[p++],n=read(),from=p,end=p+n;
    if(id===6){one=read()===1}
    if(id===7){const c=read(),body=Buffer.concat([uleb(c+1),b.subarray(p,end),Buffer.from([2,115,112,3,0])]);out.push(Buffer.from([7]),uleb(body.length),body);done=true}else out.push(b.subarray(at,end));
    p=end}
  if(!done||!one)throw new Error("The engine file is not built the way openStack expects.");
  const w=Buffer.concat(out);new WebAssembly.Module(w);return w}
