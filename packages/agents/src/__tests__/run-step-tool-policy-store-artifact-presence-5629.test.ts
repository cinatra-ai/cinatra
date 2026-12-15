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
// The harness of run-step-tool-policy-store.test.ts (cinatra#3745, cinatra#3089).
import { bindRunStepToolPolicy } from "../run-step-tool-policy-store";
const source=JSON.stringify({flow:{id:"step"}});const hash=createHash("sha256").update(source).digest("hex");
const policy={version:1,contextId:"ctx",sourceSha256:hash,executedSourceSha256:hash,declarationSourceSha256:hash,source} as const;
const input=()=>({orgId:"org",runId:"run",executionAttemptId:"attempt",policy,authority:{} as never});
beforeEach(()=>{h.bound=undefined;h.calls=[];h.run={id:"run",orgId:"org",status:"running",executionAttemptId:"attempt",a2aContextId:"ctx"};});
// cinatra#5629: the presence bound beside the pause steps (cinatra#3089), in the same insert.
describe("the artifact-output presence bound with the pause steps (cinatra#5629)",()=>{
 const steps={steps:[{stepNumber:1,artifactReviewGateNode:"g",artifactReviewTargetsInput:"t"}]};
 const serde=()=>import("../agent-run-serde");
 // cinatra#5629: whether the mounted source declares an artifact output is bound beside its steps, so the run's end
 // can read it from the run's own record; a compile that did not say leaves it out (read as unknown).
 it("binds whether the mounted source declares an artifact output beside the steps (cinatra#5629)",async()=>{
  await bindRunStepToolPolicy({...input(),pauseSteps:{approvalPolicy:steps,hasArtifactBindings:false}} as never);
  expect(((h.bound as {policy:Record<string,unknown>}).policy).pauseSteps).toEqual({version:1,approvalPolicy:steps,hasArtifactBindings:false});
  expect(await (await serde()).readRunPauseSteps("run","org")).toEqual({approvalPolicy:steps});
 });
 // cinatra#5630: the full declaration of the same compile is bound beside the presence, in the same insert.
 it("binds the declaration the dispatch compile returned beside the presence (cinatra#5630)",async()=>{
  const declaration=JSON.stringify({v:1,bindings:[],producesRefs:[{extension:"@example-org/made-up-artifact"}]});
  await bindRunStepToolPolicy({...input(),pauseSteps:{approvalPolicy:steps,hasArtifactBindings:false,artifactBindings:declaration}} as never);
  expect(((h.bound as {policy:Record<string,unknown>}).policy).pauseSteps).toEqual({version:1,approvalPolicy:steps,hasArtifactBindings:false,artifactBindings:declaration});
 });
 it("a compile that did not report the presence binds the steps without it (cinatra#5629)",async()=>{
  await bindRunStepToolPolicy({...input(),pauseSteps:{approvalPolicy:steps}} as never);
  expect(((h.bound as {policy:Record<string,unknown>}).policy).pauseSteps).toEqual({version:1,approvalPolicy:steps});
 });
});
