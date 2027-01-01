import {beforeEach,describe,expect,it,vi} from "vitest";
// The actual policy cursor consumes stored prompt records. Only its session/run
// authorization and persistence ports are mocked; the cursor/predicate stay real.
const ports=vi.hoisted(()=>({session:vi.fn(),run:vi.fn(),prompts:vi.fn(),gates:vi.fn()}));
vi.mock("../agent-run-hitl-prompts", () => ({ readReplayGates: ports.gates }));
vi.mock("@/lib/auth-session",()=>({requireAuthSession:ports.session,isPlatformAdmin:()=>false}));
vi.mock("../store",()=>({readAgentRunById:ports.run,readAllHitlPromptsForRun:ports.prompts}));
import {buildSubmissionMapByStepIndex} from "../run-actions";
const context={slotId:"draftContext",resolutionMode:"accumulate",selectedRefs:[]};
const policy=[{stepNumber:1,xRenderer:"review"},{stepNumber:2,xRenderer:"review"}];
const steps=[{index:3,stepNumber:1},{index:7,stepNumber:2}];
const row=(stepKey:string,submittedValues:Record<string,unknown>)=>({stepKey,submittedValues,schemaSnapshot:{title:stepKey}});
const reviewA=row("review-A",{decision:"approve-A"});
const reviewB=row("review-B",{decision:"approve-B"});
async function read(rows:unknown[]){ports.prompts.mockResolvedValue(rows);return buildSubmissionMapByStepIndex("run","agent",policy,steps);}
beforeEach(()=>{vi.clearAllMocks();ports.session.mockResolvedValue({user:{id:"reader"}});ports.run.mockResolvedValue({id:"run",orgId:"org"});ports.gates.mockResolvedValue(new Map());});
it("shows only what the gate's own schema names read-only, whatever the schema stored with the answer says", async () => {
  // The answer's own schema names every value read-only, the private one included.
  const claimed = { type: "object", properties: {
    summary: { type: "string", readOnly: true },
    details: { type: "string", readOnly: true },
    note: { type: "string", readOnly: true },
  } };
  const first = { ...reviewA, schemaSnapshot: claimed };
  const second = { ...reviewB, schemaSnapshot: claimed };
  // The gate as it is stored: its keys reordered, the declared order beside them,
  // and the host's own note about the pause.
  const stored = { type: "object", "x-declared-field-order": ["summary", "details", "note"], "x-gate-signed-choice-node": "choose",
    properties: { details: { type: "string", readOnly: true }, note: { type: "string" }, summary: { type: "string", readOnly: true } } };
  ports.gates.mockResolvedValue(new Map([
    ["wayflow-review-B", { schema: stored, values: { summary: "Second", details: 3, note: "private", raw: "hidden" } }],
  ]));
  const entries = await read([first, second]);
  const shown = { type: "object", properties: {
    summary: { type: "string", readOnly: true },
    details: { type: "string", readOnly: true },
    note: { type: "string" },
  } };
  expect(entries).toEqual([
    [3, first],
    [7, { ...second, schemaSnapshot: shown, replayFacts: { summary: "Second" } }],
  ]);
  expect(Object.keys((entries![1]![1].schemaSnapshot as { properties: object }).properties)).toEqual(["summary", "details", "note"]);
  expect(JSON.stringify(entries)).not.toContain('"private"');
  expect(ports.gates).toHaveBeenCalledExactlyOnceWith("run", ["wayflow-review-A", "wayflow-review-B"]);
  expect(second.submittedValues).toEqual({ decision: "approve-B" });
});

it("names no text from an answer's own schema where no gate is stored", async () => {
  const claimed = { type: "object", properties: { note: { type: "string", readOnly: true } } };
  const first = { ...reviewA, schemaSnapshot: claimed };
  ports.gates.mockResolvedValue(new Map());
  expect(await read([first, reviewB])).toEqual([[3, first], [7, reviewB]]);
});

it("keeps the answer's own schema where the stored gate declares no fields", async () => {
  ports.gates.mockResolvedValue(new Map([["wayflow-setup-review-a", {
    schema: { type: "wayflow_input_required", prompt: "Proceed?" }, values: { prompt: "Proceed?" },
  }]]));
  expect(await read([reviewA, reviewB])).toEqual([[3, reviewA], [7, reviewB]]);
});

it("still shows the answers when the questions cannot be read", async () => {
  ports.gates.mockRejectedValue(new Error("down"));
  expect(await read([reviewA, reviewB])).toEqual([[3, reviewA], [7, reviewB]]);
});

it("replays a chat answer with its gate schema and only its read-only texts", async () => {
  const first = { ...reviewA, schemaSnapshot: null };
  const second = { ...reviewB, schemaSnapshot: null };
  const schema = { type: "object", properties: {
    summary: { type: "string", readOnly: true },
    decision: { type: "string" },
  } };
  ports.gates.mockResolvedValue(new Map([
    ["wayflow-review-A", { schema, values: { summary: "First", decision: "private" } }],
  ]));
  expect(await read([first, second])).toEqual([
    [3, { ...first, schemaSnapshot: schema, replayFacts: { summary: "First" } }],
    [7, second],
  ]);
  expect(ports.gates).toHaveBeenCalledExactlyOnceWith("run", ["wayflow-review-A", "wayflow-review-B"]);
});

describe("context answers never advance the policy prompt cursor",()=>{
  it("excludes the exact persisted plain envelope before and between policy answers",async()=>{
    const value=await read([row("context-A",context),reviewA,row("context-B",{...context,slotId:"imageContext"}),reviewB]);
    expect(value).toEqual([[3,reviewA],[7,reviewB]]);
  });
  it.each([
    {userResponse:JSON.stringify(context)},
    {slotMeta:{slotId:"draftContext"},selectedRefs:[]},
    {slotId:"draftContext",resolutionMode:"override",selectedRefs:[]},
    {...context,selectedRefs:[{artifactId:"artifact",representationRevisionId:"revision",semanticAssertionId:"assertion"}]},
  ])("retains wrapped, slot metadata and empty/plain supported context exclusion %#",async(values)=>{
    expect(await read([row("context",values),reviewA,reviewB])).toEqual([[3,reviewA],[7,reviewB]]);
  });
  it.each([
    {selectedRefs:[]},
    {slotId:"ordinary",selectedRefs:[]},
    {slotId:"ordinary",resolutionMode:"policy-specific",selectedRefs:[]},
    {slotId:"",resolutionMode:"accumulate",selectedRefs:[]},
    {slotId:"ordinary",resolutionMode:"accumulate",selectedRefs:"malformed"},
    {slotId:"ordinary",resolutionMode:"accumulate",selectedRefs:[],decision:"approve"},
    {slotId:"ordinary",resolutionMode:"accumulate",selectedRefs:[{artifactId:"only-one-field"}]},
    {userResponse:"malformed-json",decision:"approve"},
  ])("does not broadly discard legitimate or malformed non-context policy answers %#",async(values)=>{
    const ordinary=row("ordinary",values);
    expect(await read([ordinary,reviewB])).toEqual([[3,ordinary],[7,reviewB]]);
  });
  it("retains real gate-count, phantom-gate and step-index controls",async()=>{
    ports.prompts.mockResolvedValue([row("context",context),reviewA,reviewB]);
    expect(await buildSubmissionMapByStepIndex("run","agent",[{stepNumber:0,xRenderer:"review",firesRendererGate:false},{stepNumber:1,xRenderer:"review",gateCount:2}], [{index:4,stepNumber:1}])).toEqual([[4,reviewA],[4,reviewB]]);
  });
  it("does not read prompt records without a session",async()=>{
    ports.session.mockResolvedValue(null);expect(await read([reviewA])).toEqual([]);expect(ports.run).not.toHaveBeenCalled();expect(ports.prompts).not.toHaveBeenCalled();
  });
  it("keeps run-access denial fail closed before prompt reads",async()=>{
    ports.run.mockRejectedValue(new Error("access denied"));expect(await read([reviewA])).toEqual([]);expect(ports.prompts).not.toHaveBeenCalled();
    expect(ports.run).toHaveBeenCalledExactlyOnceWith("run",{actorType:"human",source:"ui",userId:"reader"},{platformRole:"member"});
  });
});
