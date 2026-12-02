import { request } from 'node:https';
import assert from 'node:assert/strict';

// Exercise the real browser protocol over trusted HTTPS without logging cookies,
// authorization codes, password fields or tokens. Caller owns the test runtime.
export async function smokeAdminSso({origin,ca,account,password,userId}) {
  const cookies=new Map();
  const visit=(path,form)=>new Promise((resolve,reject)=>{
    const url=new URL(path,origin);assert.equal(url.origin,origin,'SSO must remain on this deployment');
    const req=request(url,{method:form?'POST':'GET',ca,headers:{Cookie:[...cookies].map(([name,value])=>`${name}=${value}`).join('; '),...(form?{'Content-Type':'application/x-www-form-urlencoded',Origin:origin}:{})}},res=>{
      for(const value of res.headers['set-cookie']??[]){const pair=value.split(';')[0],index=pair.indexOf('=');cookies.set(pair.slice(0,index),pair.slice(index+1));}
      let body='';res.on('data',chunk=>body+=chunk);res.on('end',()=>resolve({status:res.statusCode,location:res.headers.location,body,url:url.href}));
    });req.on('error',reject);req.end(form?.toString());
  });
  async function follow(result){for(let i=0;i<12&&result.location;i++)result=await visit(result.location);return result;}
  let page=await follow(await visit('/auth/admin/login'));
  if(!/name="login"/.test(page.body)&&new URL(page.url).pathname.startsWith('/identity/interaction/'))page=await visit(new URL(page.url).pathname+'?view=login');
  assert.equal(page.status,200,'Identity login form must render');assert.match(page.body,/name="login"/);
  const csrf=page.body.match(/name="csrf" value="([^"]+)"/)?.[1],action=page.body.match(/<form method="post" action="([^"]+)"/)?.[1];
  assert.ok(csrf&&action,'Identity must provide a CSRF-protected password form');
  const completed=await follow(await visit(action.replaceAll('&amp;','&'),new URLSearchParams({csrf,login:account,password})));
  assert.equal(completed.status,200,'Admin callback must finish');
  const response=await visit('/auth/admin/session'),session=JSON.parse(response.body);
  assert.equal(response.status,200);assert.equal(session.authenticated,true);assert.equal(session.user.userId,userId);
  return {adminBrowserSso:true};
}
