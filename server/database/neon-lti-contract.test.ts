import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { NeonQueryClient } from './neon-query-client';
test('signed synthetic LTI launch accepts once and replay rejected before any Firebase token', async()=>{
  process.env.DATABASE_PROVIDER='neon';
  const toolKey=crypto.generateKeyPairSync('rsa',{modulusLength:2048});
  const lms=crypto.generateKeyPairSync('rsa',{modulusLength:2048});
  const issuer='https://lms.example.invalid', keyId='synthetic-key', email='synthetic@example.invalid';
  Object.assign(process.env,{LTI_ISSUER:issuer,LTI_CLIENT_ID:'synthetic-client',LTI_DEPLOYMENT_ID:'synthetic-deployment',LTI_AUTH_URL:issuer+'/auth',LTI_JWKS_URL:issuer+'/jwks',LTI_PRIVATE_KEY:toolKey.privateKey.export({format:'pem',type:'pkcs8'}).toString()});
  const oldFetch=globalThis.fetch;
  globalThis.fetch=async(u:any)=>{
    assert.equal(String(u),issuer+'/jwks');
    return new Response(JSON.stringify({keys:[{...lms.publicKey.export({format:'jwk'}),kid:keyId}]}),{status:200});
  };
  const { ltiService }=await import('../services/lti.service.js');
  const { firebaseAdminService }=await import('../services/firebase-admin.service.js');
  const { unifiedDb }=await import('../services/unified-database.service.js');
  const { registerLtiRoutes }=await import('../routes/lti.routes.js');
  const nonces=new Set<string>();
  const db=new NeonQueryClient(async(sql,values)=>{
    if(sql.startsWith('INSERT INTO public."lti_nonces"')) {
      const nonce=String(values[0]); if(nonces.has(nonce))throw {code:'23505'};
      nonces.add(nonce); return {rows:[]};
    }
    if(sql.startsWith('SELECT') && sql.includes('public."users"')) return {rows:[{id:1,email}]};
    if(sql.startsWith('SELECT') && sql.includes('public."user_roles"')) return {rows:[{role:'student'}]};
    throw new Error('Unexpected SQL');
  });
  // Only test-local dependency seam; no production DB or Firebase request.
  (unifiedDb as any).supabase=db;
  (unifiedDb as any).isInitialized=true;
  let minted=0;
  Object.assign(firebaseAdminService,{getUserByEmail:async(addr:string)=>{assert.equal(addr,email);return {uid:'synthetic'}},createUser:async()=>{throw new Error('Unexpected Firebase write')},createCustomToken:async()=>{minted++;return 'synthetic-firebase-token'}});
  try {
    let handler:any;
    registerLtiRoutes({get(){},all(){},post(path:string,fn:any){if(path==='/api/lti/launch')handler=fn}} as any);
    const redirect=new URL(ltiService.buildLoginRedirect({iss:issuer,client_id:'synthetic-client',login_hint:'synthetic'},'https://tool.example.invalid/api/lti/launch'));
    const nonce=redirect.searchParams.get('nonce'), state=redirect.searchParams.get('state');
    const prefix='https://purl.imsglobal.org/spec/lti/claim/';
    const id_token=jwt.sign({nonce,email,[prefix+'deployment_id']:'synthetic-deployment',[prefix+'message_type']:'LtiResourceLinkRequest',[prefix+'custom']:{scenario:'1'}},lms.privateKey,{issuer,audience:'synthetic-client',subject:'synthetic-subject',algorithm:'RS256',keyid:keyId,expiresIn:'5m'});
    const response=()=>{const result={status:0,location:''};return {result,res:{redirect(status:number,location:string){result.status=status;result.location=location}}}};
    const first=response();await handler({body:{id_token,state}},first.res);
    assert.equal(first.result.status,303);assert.match(first.result.location,/token=synthetic-firebase-token/);
    const replay=response();await handler({body:{id_token,state}},replay.res);
    assert.equal(replay.result.status,303);assert.match(replay.result.location,/error=replay/);assert.equal(minted,1);
    const invalid=response();await handler({body:{id_token,state:'invalid'}},invalid.res);
    assert.match(invalid.result.location,/error=invalid_state/);assert.equal(minted,1);
  } finally {globalThis.fetch=oldFetch}
});
