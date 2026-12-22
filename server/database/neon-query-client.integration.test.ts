import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createNeonQueryClient } from './neon-query-client';

const enabled = process.env.LTI_NEON_QA === '1';
// No integration test may target the migrated records or a production database.
if (enabled) {
  const name = new URL(process.env.NEON_DATABASE_URL || '').pathname;
  assert.equal(name, '/lti_adapter_qa');
  assert.equal(process.env.DATABASE_PROVIDER, 'neon');
}
test('isolated Neon: real SQL for synthetic student/teacher session', { skip: !enabled }, async () => {
  const c = createNeonQueryClient();
  const uuid = crypto.randomUUID();
  const teacher = 'teacher-' + uuid + '@example.invalid';
  const student = 'student-' + uuid + '@example.invalid';
  async function one(q: PromiseLike<any>) {
    const r = await q;
    assert.equal(r.error,null);
    assert.ok(r.data);
    return r.data;
  }
  await one(c.from('users').insert({email:teacher,role:'admin',firebase_uid:'qa-teacher-'+uuid}).select().single());
  const s = await one(c.from('users').insert({email:student,role:'student',firebase_uid:'qa-student-'+uuid}).select().single());
  const sc = await one(c.from('scenarios').insert({title:'Synthetic case',description:'QA',patient_prompt:'QA',created_by:teacher,evaluation_criteria:{criteria:[]}}).select().single());
  const se = await one(c.from('sessions').insert({session_id:'qa-'+uuid,student_email:student,scenario_id:sc.id}).select().single());
  await one(c.from('exchanges').insert({session_id:se.id,question:'Synthetic question',response:'Synthetic response',metadata:{email:student}}).select().single());
  await one(c.from('evaluations').insert({session_id:se.id,scenario_id:sc.id,student_email:student,scores:{synthetic:1},strengths:['QA'],weaknesses:[],recommendations:[],global_score:80}).select().single());
  await one(c.from('student_progress_snapshots').insert({session_id:se.id,student_email:student,scenario_id:sc.id,strengths:['QA'],weaknesses:[],progress_indicators:{synthetic:1},exchange_count:1}).select().single());
  const ts = await one(c.from('training_sessions').insert({title:'QA',created_by:teacher,scenario_ids:[sc.id]}).select().single());
  await one(c.from('training_session_students').insert({training_session_id:ts.id,student_email:student}).select().single());

  const joined = await one(c.from('student_progress_snapshots').select('*,sessions!inner(student_email,session_id),scenarios!inner(id,title,created_by)').eq('session_id',se.id).single());
  assert.equal(joined.sessions.student_email,student);
  assert.equal(joined.scenarios.created_by,teacher);
  assert.deepEqual(joined.strengths,['QA']);
  const filtered = await one(c.from('student_progress_snapshots').select('*').eq('session_id',se.id).eq('student_email','unrelated@example.invalid'));
  assert.equal(filtered.length,0);
  const own = await one(c.from('training_sessions').select('*').orCreatedOrAssigned(teacher,[]));
  assert.ok(own.some((x:any)=>x.id===ts.id));
  const history=await one(c.from('exchanges').select('*').contains('metadata',{email:student}));
  assert.equal(history.length,1);
  const upsert=await one(c.from('users').upsert({email:student,name:'Synthetic updated'},{onConflict:'email'}).select().single());
  assert.equal(upsert.id,s.id);
  assert.equal(upsert.name,'Synthetic updated');

});
