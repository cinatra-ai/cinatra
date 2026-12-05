import { beforeEach, describe, it, expect, vi } from "vitest";
import { createHash } from "node:crypto";
const h=vi.hoisted(()=>({bound:undefined as unknown,run:{id:"run",orgId:"org",status:"running",executionAttemptId:"attempt",a2aContextId:"ctx"} as Record<string,unknown>,calls:[] as string[]}));
vi.mock("../schema",()=>({agentRuns:{id:"id",orgId:"org"},agentRunOutwardActionPolicies:{runId:"run",orgId:"org",policy:"policy"}}));
// cinatra#3089: the pause's read of the bound row (readRunPauseSteps) is a plain select.
vi.mock("../db",()=>({db:{transaction:()=>{throw Error("must use guarded seam");},select:()=>({from(){return this;},where:async()=>h.bound?[{policy:(h.bound as {policy:unknown}).policy}]:[]})}}));
vi.mock("../org-write-run-seam",()=>({guardedRunWrite:async(authority:unknown,input:{orgId:string;runId:string},body:(tx:object)=>Promise<unknown>)=>{
 if(!authority||input.orgId!=="org"||input.runId!=="run")throw Error("ordinary authority refused");h.calls.push("org-first-guard");let n=0;
 const tx={select:()=>{const current=n++;return {from(){return this;},where(){return this;},for(){h.calls.push("row-fence");return Promise.resolve(current===0?[h.run]:h.bound?[h.bound]:[]);}};},insert:()=>({values:(value:unknown)=>({onConflictDoNothing:async()=>{h.calls.push("insert-once");h.bound??=value;}})}),
  update:()=>({set:(value:{executionAttemptId:string})=>({where:()=>({returning:async()=>{h.calls.push("move");if(!h.bound)return [];h.bound={...(h.bound as object),...value};return [{runId:"run"}];}})})})};return body(tx);
}}));
// The module is new with cinatra#3745. It is loaded here, not by a static import, so that before the
// change this file still loads and its first case fails by an assertion on the missing module.
const storeModule=await import("../run-step-tool-policy-store").catch(()=>undefined);
const { bindRunStepToolPolicy }=(storeModule??{}) as typeof import("../run-step-tool-policy-store");
it("the run step tool policy store module exists (cinatra#3745)",()=>{expect(storeModule).toBeDefined();});
const source=JSON.stringify({flow:{id:"step"}});const hash=createHash("sha256").update(source).digest("hex");
const policy={version:1,contextId:"ctx",sourceSha256:hash,executedSourceSha256:hash,declarationSourceSha256:hash,source} as const;
const input=()=>({orgId:"org",runId:"run",executionAttemptId:"attempt",policy,authority:{} as never});
beforeEach(()=>{h.bound=undefined;h.calls=[];h.run={id:"run",orgId:"org",status:"running",executionAttemptId:"attempt",a2aContextId:"ctx"};});
describe("immutable first dispatch source binding through actual guarded store seam",()=>{
 it("takes org authority then run lock and inserts exactly once",async()=>{
  await bindRunStepToolPolicy(input());expect(h.calls.slice(0,3)).toEqual(["org-first-guard","row-fence","insert-once"]);expect((h.bound as {policy:unknown}).policy).toEqual(policy);
  await bindRunStepToolPolicy(input());expect(h.bound).toEqual({policy,runId:"run",orgId:"org",executionAttemptId:"attempt"});
 });
 it("refuses mutable source rebinding under the same run",async()=>{
  await bindRunStepToolPolicy(input());await expect(bindRunStepToolPolicy({...input(),policy:{...policy,executedSourceSha256:"f".repeat(64)}})).rejects.toThrow("step_tool_dispatch_rebind_refused");expect((h.bound as {policy:unknown}).policy).toEqual(policy);
 });
 it("a retried run under a fresh attempt moves the binding only for the identical graph (the failed-run retry)",async()=>{
  await bindRunStepToolPolicy(input());h.run.executionAttemptId="attempt-b";
  await bindRunStepToolPolicy({...input(),executionAttemptId:"attempt-b"});
  expect(h.bound).toEqual({policy,runId:"run",orgId:"org",executionAttemptId:"attempt-b"});
  h.run.executionAttemptId="attempt-c";
  await expect(bindRunStepToolPolicy({...input(),executionAttemptId:"attempt-c",policy:{...policy,executedSourceSha256:"f".repeat(64)}})).rejects.toThrow("step_tool_dispatch_rebind_refused");
  expect(h.bound).toEqual({policy,runId:"run",orgId:"org",executionAttemptId:"attempt-b"});
 });
 it("refuses absent authority, stopped run, wrong context and stale attempt",async()=>{
  await expect(bindRunStepToolPolicy({...input(),authority:undefined as never})).rejects.toThrow("ordinary authority refused");
  for(const change of [{status:"completed"},{a2aContextId:"other"},{executionAttemptId:"other"}]){Object.assign(h.run,{status:"running",a2aContextId:"ctx",executionAttemptId:"attempt"},change);await expect(bindRunStepToolPolicy(input())).rejects.toThrow("step_tool_dispatch_binding_mismatch");expect(h.bound).toBeUndefined();}
 });
});

// cinatra#3089: the steps compiled from the mounted source are bound with it, in the same row and write. A binding
// without them (written before they were bound) reads as none, so a pause reads as before; never a failure.
describe("the pause steps bound with the source (cinatra#3089)",()=>{
 const steps={steps:[{stepNumber:1,artifactReviewGateNode:"g",artifactReviewTargetsInput:"t"}]};
 const serde=()=>import("../agent-run-serde");
 it("binds the steps it is given with the source, in the one insert",async()=>{
  await bindRunStepToolPolicy({...input(),pauseSteps:{approvalPolicy:steps}} as never);
  expect(h.calls.slice(0,3)).toEqual(["org-first-guard","row-fence","insert-once"]);
  // red-first-expect: readRunPauseSteps is not a function
  expect(await (await serde()).readRunPauseSteps("run","org")).toEqual({approvalPolicy:steps});
 });
 it("a binding written before steps were bound reads as none (the rolling-upgrade rule), and so does no binding",async()=>{
  // red-first-expect: readRunPauseSteps is not a function
  expect(await (await serde()).readRunPauseSteps("run","org")).toBeNull();
  await bindRunStepToolPolicy(input());
  expect((h.bound as {policy:unknown}).policy).toEqual(policy);
  expect(await (await serde()).readRunPauseSteps("run","org")).toBeNull();
 });
 it("a binding that records no steps (none could be compiled) refuses the read",async()=>{
  await bindRunStepToolPolicy({...input(),pauseSteps:null} as never);
  await expect((await serde()).readRunPauseSteps("run","org")).rejects.toThrow("no pause steps were compiled");
 });
 it("a retry re-binds the same source and keeps the first dispatch's steps",async()=>{
  await bindRunStepToolPolicy({...input(),pauseSteps:{approvalPolicy:steps}} as never);
  h.run.executionAttemptId="attempt-b";
  await bindRunStepToolPolicy({...input(),executionAttemptId:"attempt-b",pauseSteps:{approvalPolicy:{steps:[]}}} as never);
  expect(await (await serde()).readRunPauseSteps("run","org")).toEqual({approvalPolicy:steps});
 });
 // cinatra#5629: whether the mounted source declares an artifact output is bound beside its steps, so the run's end
 // can read it from the run's own record; a compile that did not say leaves it out (read as unknown).
 it("binds whether the mounted source declares an artifact output beside the steps (cinatra#5629)",async()=>{
  await bindRunStepToolPolicy({...input(),pauseSteps:{approvalPolicy:steps,hasArtifactBindings:false}} as never);
  expect(((h.bound as {policy:Record<string,unknown>}).policy).pauseSteps).toEqual({version:1,approvalPolicy:steps,hasArtifactBindings:false});
  expect(await (await serde()).readRunPauseSteps("run","org")).toEqual({approvalPolicy:steps});
 });
 it("a compile that did not report the presence binds the steps without it (cinatra#5629)",async()=>{
  await bindRunStepToolPolicy({...input(),pauseSteps:{approvalPolicy:steps}} as never);
  expect(((h.bound as {policy:Record<string,unknown>}).policy).pauseSteps).toEqual({version:1,approvalPolicy:steps});
 });
});
