/**
 * Hermetic regression gate for blog-wordpress-publish-agent.
 *
 * OAS validator gates + 7 structural pins + instruction-contract assertions.
 *
 * At this pin the flow is the ARTIFACT-REFERENCE road: it is handed one pinned
 * artifact revision (postArtifactId + postRepresentationRevisionId), the steps
 * around it read and write the artifact through the host's own primitives, and
 * it reaches no blog record at all. Nothing is created before the person
 * confirms, so the blog-record road's facts (a generation poll, the
 * post.wordpressDrafts[] extraction, the delete-on-reject call) are
 * negative-asserted rather than required — they are what this pin removed.
 *
 * The pack ships NO screen of its own (cinatra#3650, #4313, #4150): the run
 * parks on the host's review of the pinned revision (gather_review_target ->
 * review_post, marked cinatra.artifactReview) before the words are read, and
 * TWO nodes are declared publishing steps (publishes: true + publishRows), so
 * the host's publish card is the stop in front of each outward call
 * (cinatra#6394): create_draft creates the post as a DRAFT (the state the
 * application's former WordPress publishing created a post in) behind the
 * first card, and publish makes that draft public behind the second card, the
 * person's separate, explicit decision. A flow check behind create_draft
 * (draft_check_wrap, draft_check, draft_branch) lets only a confirmed draft go
 * on to the second card. The post's record is read after the review (read_post_record,
 * from the start input); flow steps (a template, a jq extract and a branch)
 * check the review's answer, and only an approval goes on to the host's own
 * content read of the approved revision (artifact_content_read); every other
 * answer fails the run through the host's run_refuse. The page's
 * title is answered as plain text by a template and a jq extract behind that
 * read. The pack runs no tool module of its own. The HTML of the page is written by a model step that
 * follows a skill (write_post_html, cinatra#4893): the first card shows the title
 * and the HTML, and the create_draft step sends that HTML unchanged.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { describe, it, expect } from "vitest";

import {
  scanOasForLlmMetadata,
  scanOasForStartNodeInputsWithoutRequired,
  validateOasAgentJson,
} from "../validate-agent-json";
import { expectMessagesMatchAllowlist } from "./__fixtures__/known-broken-agents";

const agentDir = path.resolve(
  __dirname,
  "../../../../extensions/cinatra-ai/blog-wordpress-publish-agent",
);
const oasPath = path.join(agentDir, "cinatra/oas.json");
const packageJsonPath = path.join(agentDir, "package.json");

const oas = JSON.parse(fs.readFileSync(oasPath, "utf8")) as Record<string, unknown>;
// cinatra#2090 (epic #2086 S3): this agent ships no skill bundle. Its
// instructions are the `publish` node's system prompt, so the contract
// assertions below read THAT — same bytes, new home.
const skill = [
  (oas as { description?: string }).description ?? "",
  (oas as { $referenced_components: Record<string, { data?: { system?: string } }> })
    .$referenced_components["publish"].data?.system ?? "",
].join("\n\n");
// The first publishing step's instruction: it creates the post as a draft
// (cinatra#6394), so the facts about the title, the HTML and the status sent
// are read from here and the facts about making the draft public from `skill`.
// The read is safe at load on purpose: a flow that has no `create_draft` step
// (the one-step flow before this pin) leaves the text empty, so the file loads
// and the tests that pin the two-step flow fail there by assertion. Inside the
// tests a missing step is read strictly and fails the test.
const draftSkill =
  (oas as { $referenced_components: Record<string, { data?: { system?: string } } | undefined> })
    .$referenced_components["create_draft"]?.data?.system ?? "";
const pkg = JSON.parse(fs.readFileSync(packageJsonPath, "utf8")) as Record<string, unknown>;

// The runtime surfaces whatever data edge feeds a step's input, so a test that
// only checks an input's NAME, or that some edge exists, lets a retargeted
// edge through. These read every data edge into one step, with its source node
// and output, as an exact set.
type FlowRef = { $component_ref: string };
type DataEdge = {
  source_node: FlowRef;
  source_output: string;
  destination_node: FlowRef;
  destination_input: string;
};
const dataEdges = oas.data_flow_connections as DataEdge[];
const stepOf = (id: string) =>
  (oas.$referenced_components as Record<string, Record<string, unknown>>)[id];
/** Every data edge into `id` as `source.output->input`, sorted. */
const edgesInto = (id: string): string[] =>
  dataEdges
    .filter((e) => e.destination_node.$component_ref === id)
    .map((e) => `${e.source_node.$component_ref}.${e.source_output}->${e.destination_input}`)
    .sort();
const titlesOf = (list: unknown): string[] =>
  (list as Array<{ title: string }>).map((i) => i.title).sort();

describe("blog-wordpress-publish-agent OAS validates", () => {
  it("validateOasAgentJson returns only the findings the allowlist records (cinatra#4150)", () => {
    expectMessagesMatchAllowlist("blog-wordpress-publish-agent", validateOasAgentJson(oas));
  });

  it("scanOasForLlmMetadata returns []", () => {
    expect(scanOasForLlmMetadata(oas)).toEqual([]);
  });

  it("scanOasForStartNodeInputsWithoutRequired returns []", () => {
    expect(scanOasForStartNodeInputsWithoutRequired(oas)).toEqual([]);
  });
});

describe("blog-wordpress-publish-agent — 7 structural pins", () => {
  it("Pin 1: agentspec_version + component_type", () => {
    expect(oas.agentspec_version).toBe("26.1.0");
    expect(oas.component_type).toBe("Flow");
  });

  it("Pin 2: packageName matches package.json", () => {
    const meta = (oas.metadata as Record<string, unknown>).cinatra as Record<string, unknown>;
    expect(meta.packageName).toBe(pkg.name);
    expect(meta.packageName).toBe("@cinatra-ai/blog-wordpress-publish-agent");
  });

  it("Pin 3: openai/gpt-5.5 LLM pair, no capabilityRequired", () => {
    const meta = (oas.metadata as Record<string, unknown>).cinatra as Record<string, unknown>;
    const llm = meta.llm as Record<string, unknown>;
    expect(llm.preferredProvider).toBe("openai");
    expect(llm.preferredModel).toBe("gpt-5.5");
    expect(llm.capabilityRequired).toBeUndefined();
  });

  it("Pin 4: no pack screen (no hitlScreens) + toolboxes OMITTED; two publishing steps: create_draft, then publish", () => {
    const meta = (oas.metadata as Record<string, unknown>).cinatra as Record<string, unknown>;
    expect(meta.hitlScreens).toBeUndefined();
    expect(meta.toolboxes).toBeUndefined();
    const components = oas.$referenced_components as Record<string, Record<string, unknown>>;
    const cinatraOf = (id: string): Record<string, unknown> =>
      ((components[id].metadata ?? {}) as Record<string, unknown>).cinatra as Record<string, unknown> ?? {};
    // Exactly two steps are declared publishing steps, so the host stops the
    // run on exactly two publish cards: the first in front of the draft's
    // creation, the second in front of the step that makes the draft public.
    expect(
      Object.keys(components)
        .filter((id) => cinatraOf(id).publishes === true)
        .sort(),
    ).toEqual(["create_draft", "publish"]);
    // The first card shows the title and the HTML that goes out. The approved
    // words are not a second row: the draft step takes only the HTML, so the
    // approval record carries the body once.
    expect(cinatraOf("create_draft").publishRows).toEqual([
      { label: "Title", input: "postTitle" },
      { label: "Post HTML", input: "postHtml" },
    ]);
    // The second card shows the draft that already exists (its title, its id
    // and its address on the site) and what declining it leaves behind. It
    // carries no body: the draft already holds the HTML the first card showed.
    expect(cinatraOf("publish").publishRows).toEqual([
      { label: "Title", input: "postTitle" },
      { label: "Draft id on the site", input: "draftPostId" },
      { label: "Draft address", input: "draftAddress" },
      { label: "If you do not publish", input: "declineNote" },
    ]);
    // Neither the write-back nor the HTML step is a publishing step.
    expect(cinatraOf("write_address").publishes).toBe(false);
    expect(cinatraOf("write_post_html").publishes).toBe(false);
  });

  it("Pin 4b: the host review of the pinned revision comes before anything is read for publishing", () => {
    type Ref = { $component_ref: string };
    const components = oas.$referenced_components as Record<string, Record<string, unknown>>;
    const gather = components.gather_review_target;
    expect(gather.component_type).toBe("ApiNode");
    const gatherData = gather.data as { tool?: string; input?: Record<string, unknown> };
    expect(gatherData.tool).toBe("artifacts_get");
    expect(gatherData.input?.reviewTargets).toBe(
      '[{"artifactId": "{{ postArtifactId }}", "representationRevisionId": "{{ postRepresentationRevisionId }}"}]',
    );
    const gate = components.review_post;
    expect(gate.component_type).toBe("InputMessageNode");
    const gateMeta = (gate.metadata as Record<string, unknown>).cinatra as Record<string, unknown>;
    expect(gateMeta.artifactReview).toEqual({ targetsInput: "reviewTargets" });
    expect(gateMeta.requiresApproval).toBe(true);
    // artifacts_get answers only `{ artifact }`. The target set reaches the gate
    // only because the host echoes the call's input back on this flag, so the
    // gather step's declared output and its edge into the gate's marked input
    // are what carry it. The real echo is driven with this node in
    // src/__tests__/passthrough-wordpress-review-gate-gets-its-targets.test.ts.
    expect((gatherData as { result_input_passthrough?: unknown }).result_input_passthrough).toBe(true);
    expect((gather.outputs as Array<{ title: string }>).map((o) => o.title)).toContain("reviewTargets");
    const targetEdges = (
      oas.data_flow_connections as Array<{
        source_node: Ref;
        source_output: string;
        destination_node: Ref;
        destination_input: string;
      }>
    ).filter((e) => e.destination_node.$component_ref === "review_post");
    expect(
      targetEdges.map(
        (e) => `${e.source_node.$component_ref}.${e.source_output}->${e.destination_input}`,
      ),
    ).toEqual(["gather_review_target.reviewTargets->reviewTargets"]);
    // The review's answer is checked by flow steps (a template, a jq extract and
    // a branch) before anything is read: the read of the words sits on the
    // branch's `approved` edge and on no other edge, and every other verdict
    // fails the run through the host's run_refuse, then ends on a message node.
    const control = (
      oas.control_flow_connections as Array<{ from_node: Ref; from_branch?: string | null; to_node: Ref }>
    ).map(
      (e) =>
        `${e.from_node.$component_ref}${e.from_branch ? `[${e.from_branch}]` : ""}->${e.to_node.$component_ref}`,
    );
    expect(control).toEqual([
      "start->gather_review_target",
      "gather_review_target->review_post",
      "review_post->read_post_record",
      "read_post_record->review_answer_wrap",
      "review_answer_wrap->review_answer_check",
      "review_answer_check->review_answer_branch",
      "review_answer_branch[approved]->read_post_text",
      "review_answer_branch[not-approved]->refuse_review_not_approved",
      "refuse_review_not_approved->review_not_approved",
      "review_answer_branch[other-artifact]->refuse_review_approved_other_artifact",
      "refuse_review_approved_other_artifact->review_approved_other_artifact",
      "review_answer_branch[no-artifact]->refuse_post_under_review_missing",
      "refuse_post_under_review_missing->post_under_review_missing",
      "review_answer_branch[no-record]->refuse_post_record_missing",
      "refuse_post_record_missing->post_record_missing",
      "review_answer_branch[default]->refuse_review_names_no_revision",
      "refuse_review_names_no_revision->review_names_no_revision",
      "review_not_approved->end",
      "review_approved_other_artifact->end",
      "post_under_review_missing->end",
      "post_record_missing->end",
      "review_names_no_revision->end",
      "read_post_text->post_title_wrap",
      "post_title_wrap->post_title",
      "post_title->write_post_html",
      "write_post_html->create_draft",
      "create_draft->draft_check_wrap",
      "draft_check_wrap->draft_check",
      "draft_check->draft_branch",
      "draft_branch[draft]->publish",
      "draft_branch[default]->refuse_draft_not_created",
      "refuse_draft_not_created->draft_not_created",
      "draft_not_created->end",
      "draft_branch[unconfirmed]->refuse_draft_unconfirmed",
      "refuse_draft_unconfirmed->draft_unconfirmed",
      "draft_unconfirmed->end",
      "publish->write_address",
      "write_address->end",
    ]);
    // The one record read behind the review takes the artifact under review
    // from the start input, and only the answer-wrap step behind it takes that record.
    const recordData = components.read_post_record.data as Record<string, unknown>;
    expect(components.read_post_record.component_type).toBe("ApiNode");
    expect(recordData).toEqual({
      tool: "artifacts_get",
      input: { artifactId: "{{ postArtifactId }}" },
      agent_run_id: "{{ cinatra_run_id }}",
    });
    expect(titlesOf(components.read_post_record.inputs)).toEqual(["cinatra_run_id", "postArtifactId"]);
    expect(edgesInto("read_post_record")).toEqual([
      "start.cinatra_run_id->cinatra_run_id",
      "start.postArtifactId->postArtifactId",
    ]);
    // The first read of the artifact, in front of the review, takes the same
    // start inputs and nothing else.
    expect(edgesInto("gather_review_target")).toEqual([
      "start.cinatra_run_id->cinatra_run_id",
      "start.postArtifactId->postArtifactId",
      "start.postRepresentationRevisionId->postRepresentationRevisionId",
    ]);
    // The flow runs no pack tool at all: no step is an extension_tool call; the
    // host calls are the two record reads, the content read, the write-back and
    // the seven refusals (five behind the review, two behind the draft's creation).
    const toolsOfSteps = Object.values(components)
      .map((c) => (c.data as { tool?: string } | undefined)?.tool)
      .filter((t): t is string => typeof t === "string")
      .sort();
    expect(toolsOfSteps).not.toContain("extension_tool");
    expect(toolsOfSteps).toEqual([
      "artifact_content_read",
      "artifacts_get",
      "artifacts_get",
      "objects_update",
      "run_refuse",
      "run_refuse",
      "run_refuse",
      "run_refuse",
      "run_refuse",
      "run_refuse",
      "run_refuse",
    ]);
  });

  it("Pin 4c: the words read for publishing are the revision the review approved, not the one the run started with", () => {
    // A person can choose Regenerate on the review and approve the successor.
    // The review step answers with the approved target; flow steps check that
    // answer (review_answer_wrap -> review_answer_check -> review_answer_branch)
    // and answer the approved artifact and revision. The read step takes its
    // revision from that check and from nothing else, and the publish step
    // gets the approved artifact and revision from the read step. The start
    // revision feeds only the review itself.
    const components = oas.$referenced_components as Record<string, Record<string, unknown>>;
    const readData = components.read_post_text.data as {
      tool?: string;
      input?: Record<string, unknown>;
    };
    // The host's own content read, bound to the post type: no pack tool.
    expect(readData.tool).toBe("artifact_content_read");
    // The object type is the post type of the artifact package this pack
    // declares a required edge to (kind artifact), nothing else.
    const artifactEdges = (
      ((pkg.cinatra ?? {}) as { dependencies?: Array<Record<string, unknown>> }).dependencies ?? []
    ).filter((d) => d.kind === "artifact");
    expect(artifactEdges).toHaveLength(1);
    expect(readData.input).toEqual({
      artifactId: "{{ artifactId }}",
      representationRevisionId: "{{ representationRevisionId }}",
      objectType: `${artifactEdges[0].packageName as string}:post`,
    });
    // The pack declares no tool module any more.
    expect(((pkg.cinatra ?? {}) as { tools?: unknown }).tools).toBeUndefined();
    // The review's answer reaches the check only through the wrap step, which
    // also takes the artifact under review (from the start input) and the
    // record read behind the review.
    expect(edgesInto("review_answer_wrap")).toEqual([
      "read_post_record.artifact->postRecord",
      "review_post.reviewDecision->reviewDecision",
      "start.postArtifactId->postArtifactId",
    ]);
    expect(edgesInto("review_answer_check")).toEqual(["review_answer_wrap.output->text"]);
    expect(edgesInto("review_answer_branch")).toEqual(["review_answer_check.verdict->verdict"]);
    // The read step takes the approved artifact and revision from the check,
    // and the run id from the start input: exactly these. It is reached only
    // on the branch's approved verdict (the control edges are pinned in 4b).
    expect(edgesInto("read_post_text")).toEqual([
      "review_answer_check.artifactId->artifactId",
      "review_answer_check.representationRevisionId->representationRevisionId",
      "start.cinatra_run_id->cinatra_run_id",
    ]);
    // The page's title steps take the record's title from the check and the
    // approved words from the read, and answer the one title the card shows.
    expect(edgesInto("post_title_wrap")).toEqual([
      "read_post_text.text->text",
      "review_answer_check.recordTitle->recordTitle",
    ]);
    expect(edgesInto("post_title")).toEqual(["post_title_wrap.output->text"]);
    // The draft step takes the truncation flag from the read step, the title
    // from the title step, the HTML from the HTML step and the site from the
    // start input: one edge for each input, from exactly that source, and no
    // other edge into the step (not the words a second time). The runtime
    // surfaces whatever feeds an input, so the title and the HTML on the first
    // card and in the site write are the ones named here.
    expect(edgesInto("create_draft")).toEqual([
      "post_title.title->postTitle",
      "read_post_text.truncated->truncated",
      "start.instanceId->instanceId",
      "write_post_html.postHtml->postHtml",
    ]);
    expect(titlesOf(stepOf("create_draft").inputs)).toEqual([
      "instanceId",
      "postHtml",
      "postTitle",
      "truncated",
    ]);
    // The publish step takes the approved artifact and revision from the read
    // step, the title from the title step, the draft's id and address from the
    // draft step, the line about a decline from the draft check and the site
    // from the start input: one edge for each input, from exactly that source.
    // It takes no HTML and no words: the draft already holds the HTML.
    expect(edgesInto("publish")).toEqual([
      "create_draft.draftAddress->draftAddress",
      "create_draft.draftPostId->draftPostId",
      "draft_check.declineNote->declineNote",
      "post_title.title->postTitle",
      "read_post_text.artifactId->postArtifactId",
      "read_post_text.representationRevisionId->postRepresentationRevisionId",
      "start.instanceId->instanceId",
    ]);
    expect(titlesOf(stepOf("publish").inputs)).toEqual([
      "declineNote",
      "draftAddress",
      "draftPostId",
      "instanceId",
      "postArtifactId",
      "postRepresentationRevisionId",
      "postTitle",
    ]);
    // The HTML the person sees on the first card is the HTML the draft step
    // sends: it is written from the approved words (and from nothing else).
    expect(edgesInto("write_post_html")).toEqual(["read_post_text.text->postText"]);
    // The write-back writes onto the approved artifact, the run's own receipt
    // ends the flow, and the review's start revision feeds only the review.
    expect(edgesInto("write_address")).toEqual([
      "publish.addressPatch->addressPatch",
      "read_post_text.artifactId->postArtifactId",
      "start.cinatra_run_id->cinatra_run_id",
    ]);
    expect(edgesInto("end")).toEqual([
      "publish.addressWritten->addressWritten",
      "publish.approved->approved",
      "publish.postArtifactId->postArtifactId",
      "publish.postRepresentationRevisionId->postRepresentationRevisionId",
      "publish.publishedExternalId->publishedExternalId",
      "publish.publishedUrl->publishedUrl",
      "publish.summary->summary",
    ]);
    const edges = dataEdges.map(
      (e) =>
        `${e.source_node.$component_ref}.${e.source_output}->${e.destination_node.$component_ref}.${e.destination_input}`,
    );
    expect(edges.filter((e) => e.startsWith("start.postRepresentationRevisionId->"))).toEqual([
      "start.postRepresentationRevisionId->gather_review_target.postRepresentationRevisionId",
    ]);
  });

  it("Pin 4d: only an approval of the post under review reaches the publish; every other verdict ends the run with a message", () => {
    // The check answers a verdict and the branch sends only `approved` on. The
    // five refusals each fail the run through the host's run_refuse with their
    // own sentence, then end on their own message node, with no step that reads
    // content, writes or calls the site in between.
    const components = oas.$referenced_components as Record<string, Record<string, unknown>>;
    const branch = components.review_answer_branch;
    expect(branch, "the flow carries the review_answer_branch step").toBeTruthy();
    expect(branch.component_type).toBe("BranchingNode");
    expect(branch.mapping).toEqual({
      approved: "approved",
      "not-approved": "not-approved",
      "other-artifact": "other-artifact",
      "no-artifact": "no-artifact",
      "no-record": "no-record",
    });
    const check = components.review_answer_check;
    expect(check.component_type).toBe("PluginExtractNode");
    expect(titlesOf(check.outputs)).toEqual([
      "artifactId",
      "recordTitle",
      "representationRevisionId",
      "verdict",
    ]);
    const control = oas.control_flow_connections as Array<{
      from_node: { $component_ref: string };
      from_branch?: string | null;
      to_node: { $component_ref: string };
    }>;
    const refusals = control
      .filter((e) => e.from_node.$component_ref === "review_answer_branch" && e.from_branch !== "approved")
      .map((e) => e.to_node.$component_ref)
      .sort();
    expect(refusals).toEqual([
      "refuse_post_record_missing",
      "refuse_post_under_review_missing",
      "refuse_review_approved_other_artifact",
      "refuse_review_names_no_revision",
      "refuse_review_not_approved",
    ]);
    const successorsOf = (id: string) =>
      control.filter((e) => e.from_node.$component_ref === id).map((e) => e.to_node.$component_ref);
    for (const id of refusals) {
      const refuse = components[id];
      expect(refuse.component_type).toBe("ApiNode");
      const refuseData = refuse.data as { tool?: string; input?: { sentence?: unknown } };
      expect(refuseData.tool).toBe("run_refuse");
      expect(typeof refuseData.input?.sentence).toBe("string");
      expect((refuseData.input?.sentence as string).length).toBeGreaterThan(0);
      expect(edgesInto(id)).toEqual(["start.cinatra_run_id->cinatra_run_id"]);
      const message = id.slice("refuse_".length);
      expect(successorsOf(id)).toEqual([message]);
      expect(components[message].component_type).toBe("OutputMessageNode");
      expect(successorsOf(message)).toEqual(["end"]);
    }
    // Nothing but the approved branch leads into the content read.
    expect(
      control.filter((e) => e.to_node.$component_ref === "read_post_text").map((e) => e.from_branch),
    ).toEqual(["approved"]);
  });

  it("Pin 4e: only a post the site confirmed as a draft goes on to the second card; every other answer ends the run with a message", () => {
    // The check reads the status and the id the draft step reported and the
    // branch sends only `draft` on. Both other answers fail the run through the
    // host's run_refuse with their own sentence, then end on their own message
    // node, with no second card and no step that touches the site in between.
    const components = oas.$referenced_components as Record<string, Record<string, unknown>>;
    expect(edgesInto("draft_check_wrap")).toEqual([
      "create_draft.draftPostId->draftPostId",
      "create_draft.draftStatus->draftStatus",
    ]);
    expect(edgesInto("draft_check")).toEqual(["draft_check_wrap.output->text"]);
    expect(titlesOf(components.draft_check.outputs)).toEqual([
      "declineNote",
      "idShown",
      "statusShown",
      "verdict",
    ]);
    expect(edgesInto("draft_branch")).toEqual(["draft_check.verdict->verdict"]);
    const branch = components.draft_branch;
    expect(branch.component_type).toBe("BranchingNode");
    expect(branch.mapping).toEqual({ draft: "draft", unconfirmed: "unconfirmed" });
    const control = oas.control_flow_connections as Array<{
      from_node: { $component_ref: string };
      from_branch?: string | null;
      to_node: { $component_ref: string };
    }>;
    const successorsOf = (id: string) =>
      control.filter((e) => e.from_node.$component_ref === id).map((e) => e.to_node.$component_ref);
    const refusals = control
      .filter((e) => e.from_node.$component_ref === "draft_branch" && e.from_branch !== "draft")
      .map((e) => e.to_node.$component_ref)
      .sort();
    expect(refusals).toEqual(["refuse_draft_not_created", "refuse_draft_unconfirmed"]);
    for (const id of refusals) {
      const refuse = components[id];
      expect(refuse.component_type).toBe("ApiNode");
      const refuseData = refuse.data as { tool?: string; input?: { sentence?: unknown } };
      expect(refuseData.tool).toBe("run_refuse");
      expect(typeof refuseData.input?.sentence).toBe("string");
      expect((refuseData.input?.sentence as string).length).toBeGreaterThan(0);
      const message = id.slice("refuse_".length);
      expect(successorsOf(id)).toEqual([message]);
      expect(components[message].component_type).toBe("OutputMessageNode");
      expect(successorsOf(message)).toEqual(["end"]);
    }
    expect(edgesInto("refuse_draft_not_created")).toEqual(["start.cinatra_run_id->cinatra_run_id"]);
    // The refusal for a post the site did not confirm names its status and id,
    // and says the post may already be visible.
    expect(edgesInto("refuse_draft_unconfirmed")).toEqual([
      "draft_check.idShown->idShown",
      "draft_check.statusShown->statusShown",
      "start.cinatra_run_id->cinatra_run_id",
    ]);
    const unconfirmed = (components.refuse_draft_unconfirmed.data as { input: { sentence: string } }).input
      .sentence;
    expect(unconfirmed).toContain("{{ statusShown }}");
    expect(unconfirmed).toContain("{{ idShown }}");
    expect(unconfirmed).toContain("may already be visible");
    // Nothing but the draft branch leads into the publish step.
    expect(
      control
        .filter((e) => e.to_node.$component_ref === "publish")
        .map((e) => `${e.from_node.$component_ref}[${e.from_branch}]`),
    ).toEqual(["draft_branch[draft]"]);
  });

  it("Pin 4f (cinatra#6394): the draft is created before the person's publish decision, and the public step sits behind it", () => {
    const components = oas.$referenced_components as Record<string, Record<string, unknown>>;
    const control = oas.control_flow_connections as Array<{
      from_node: { $component_ref: string };
      to_node: { $component_ref: string };
    }>;
    // Every path of the flow from its start to the public step passes through
    // the draft step: with create_draft removed, publish cannot be reached.
    const reachable = (without: string, from: string): Set<string> => {
      const seen = new Set<string>();
      const stack = [from];
      while (stack.length > 0) {
        const id = stack.pop() as string;
        if (id === without || seen.has(id)) continue;
        seen.add(id);
        for (const e of control) if (e.from_node.$component_ref === id) stack.push(e.to_node.$component_ref);
      }
      return seen;
    };
    expect(reachable("create_draft", "start").has("publish")).toBe(false);
    expect(reachable("none", "start").has("publish")).toBe(true);
    // The draft step is entered from the HTML step only; the write-back follows
    // the public step and nothing else.
    expect(
      control.filter((e) => e.to_node.$component_ref === "create_draft").map((e) => e.from_node.$component_ref),
    ).toEqual(["write_post_html"]);
    expect(
      control.filter((e) => e.to_node.$component_ref === "write_address").map((e) => e.from_node.$component_ref),
    ).toEqual(["publish"]);
    // Both steps are publishing steps, so the host holds the run in front of
    // each until the person decides on its own card: without the second
    // decision the run stops with the draft on the site and nothing public.
    const publishes = (id: string) =>
      ((components[id].metadata as Record<string, unknown>).cinatra as Record<string, unknown>).publishes;
    expect(publishes("create_draft")).toBe(true);
    expect(publishes("publish")).toBe(true);
    // The draft step creates the post in the draft state and sends no status
    // that makes it public.
    expect(draftSkill).toContain("AS A DRAFT");
    expect(draftSkill).toContain("A draft is not public.");
    expect(draftSkill).toContain("and the status `draft`>");
    expect(draftSkill).toContain("Always send the status `draft` explicitly");
    expect(draftSkill).toContain("Never send `publish`, `future`, `private` or `pending`, and never a publish date.");
    expect(draftSkill).toContain("You never make the post public yourself.");
    // The public step acts on the draft that exists: it takes the draft's id
    // and no HTML, updates that post with the one status that publishes it,
    // creates no post, and runs only after the second decision.
    expect(titlesOf(stepOf("publish").inputs)).toContain("draftPostId");
    expect(titlesOf(stepOf("publish").inputs)).not.toContain("postHtml");
    expect(skill).toContain("Without that decision you never run and the post stays a draft.");
    expect(skill).toContain("you run only after the person chose Publish there");
    expect(skill).toContain("Choose the ability that updates an EXISTING post by its id AND can make it PUBLICLY VISIBLE");
    expect(skill).toContain("An ability that creates a new post does NOT satisfy this step.");
    expect(skill).toContain("Send no other argument: no title, no body, no excerpt, no date.");
    expect(skill).toContain("you never create a new post");
    // A decline of the second card leaves the post a draft: the failure
    // envelope says the post stays a draft on the site.
    expect(skill).toContain("(the post stays a draft on the site)");
  });

  it("Pin 5: single ApiNode targeting templated /api/llm-bridge, agent_id, no skill_source_path", () => {
    const components = oas.$referenced_components as Record<string, Record<string, unknown>>;
    const publish = components.publish as Record<string, unknown>;
    expect(publish.component_type).toBe("ApiNode");
    expect(publish.url).toBe("{{CINATRA_BASE_URL}}/api/llm-bridge");
    const data = publish.data as Record<string, unknown>;
    expect(data.agent_id).toBe("blog-wordpress-publish-agent");
    expect(data.skill_source_path).toBeUndefined();
    // The step's tool ceiling is exactly the two site tools: a step that
    // declares a list is offered those and nothing else.
    const publishMeta = (publish.metadata as Record<string, unknown>).cinatra as Record<string, unknown>;
    expect(publishMeta.tools).toEqual(["wordpress_site_tools_list", "wordpress_site_tool_write"]);
    // The draft step is the same kind of node with the same identity and the
    // same ceiling.
    const draft = components.create_draft as Record<string, unknown>;
    expect(draft.component_type).toBe("ApiNode");
    expect(draft.url).toBe("{{CINATRA_BASE_URL}}/api/llm-bridge");
    const draftData = draft.data as Record<string, unknown>;
    expect(draftData.agent_id).toBe("blog-wordpress-publish-agent");
    expect(draftData.skill_source_path).toBeUndefined();
    const draftMeta = (draft.metadata as Record<string, unknown>).cinatra as Record<string, unknown>;
    expect(draftMeta.tools).toEqual(["wordpress_site_tools_list", "wordpress_site_tool_write"]);
  });

  // THE HTML STEP FOLLOWS THE SKILL THE PACK DECLARES (cinatra#4893). The bridge
  // does not read a skill name from the step. It reads `agent_id`, which is the
  // package DIRECTORY of the consumer, resolves the consumer's one role-less,
  // required, runtime dependency of kind skill (the declared edge,
  // packages/skills/src/extension-skill-resolver.ts), and mounts that provider's
  // one bundle, only when the step names no `skill_source_path` and the
  // consumer ships no bundle of its own (src/app/api/llm-bridge/route.ts). A
  // step that declares a tool list is offered a built-in tool only when the
  // list names its kind (packages/llm/src/index.ts, STEP_BUILTIN_TOOL_TYPES),
  // so the step names the kind of the tool that reads the skill and the kind
  // of the one a provider delivers skills by. So every one of those facts is
  // pinned here, and the provider is
  // checked by what the bridge needs of it (a pinned one-bundle skill pack),
  // not by a package name: a core test does not name a pinned pack (the
  // core-pack-pin check), and the pack's own tests name it.
  it("Pin 5b: the HTML step is the one the bridge resolves the declared skill for", () => {
    const html = stepOf("write_post_html");
    expect(html, "the flow carries the write_post_html step").toBeTruthy();
    expect(html.component_type).toBe("ApiNode");
    expect(html.url).toBe("{{CINATRA_BASE_URL}}/api/llm-bridge");
    const data = html.data as Record<string, unknown>;
    // The identity the bridge reads: the agent's own directory name, and no
    // explicit skill path (that would skip the declared edge).
    expect(data.agent_id).toBe(path.basename(agentDir));
    expect(data.agent_id).toBe((stepOf("publish").data as Record<string, unknown>).agent_id);
    expect(data.agent_id).toBe((stepOf("create_draft").data as Record<string, unknown>).agent_id);
    expect(Object.hasOwn(data, "skill_source_path")).toBe(false);
    // The step declares its whole tool offer: exactly the kinds of the built-in
    // tool that reads the skill and of the one a provider delivers skills by,
    // and no data tool. No toolbox either: the skill is the only thing the
    // model is offered.
    const meta = (html.metadata as Record<string, unknown>).cinatra as Record<string, unknown>;
    expect(meta.tools).toEqual(["shell", "container_skills"]);
    expect(data.toolbox_ids).toEqual([]);
    // The approved words are the model's only input, and the HTML its only output.
    expect(titlesOf(html.inputs)).toEqual(["postText"]);
    expect(titlesOf(html.outputs)).toEqual(["postHtml"]);
    expect(String(data.user)).toContain("{{ postText }}");
    // The pack ships no bundle of its own: the bridge consults the declared
    // edge only when the co-located bundle is missing.
    expect(fs.existsSync(path.join(agentDir, "skills"))).toBe(false);

    // The declared edge: exactly one dependency of kind skill, a required
    // runtime edge with no role, so the resolver finds a single edge.
    const dependencies = ((pkg.cinatra ?? {}) as { dependencies?: Array<Record<string, unknown>> })
      .dependencies ?? [];
    const skillEdges = dependencies.filter((d) => d.kind === "skill");
    expect(skillEdges).toEqual([
      {
        packageName: expect.any(String),
        edgeType: "runtime",
        versionConstraint: { kind: "semver-range", range: "*" },
        requirement: "required",
        kind: "skill",
      },
    ]);
    expect(Object.hasOwn(skillEdges[0], "role")).toBe(false);
    const providerName = skillEdges[0].packageName as string;

    // The provider is pinned by core, is a pack of kind skill that carries that
    // name, and ships exactly one bundle: the one the step tells the model to read.
    const repoRoot = path.resolve(agentDir, "../../..");
    const lock = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "cinatra-dev-extensions.lock.json"), "utf8"),
    ) as { packages: Array<{ packageName: string }> };
    expect(lock.packages.map((p) => p.packageName)).toContain(providerName);
    const providerDir = path.join(repoRoot, "extensions", providerName.replace(/^@/, ""));
    const providerPkg = JSON.parse(fs.readFileSync(path.join(providerDir, "package.json"), "utf8")) as {
      name?: string;
      cinatra?: { kind?: string };
    };
    expect(providerPkg.name).toBe(providerName);
    expect(providerPkg.cinatra?.kind).toBe("skill");
    const bundles = fs
      .readdirSync(path.join(providerDir, "skills"), { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(path.join(providerDir, "skills", d.name, "SKILL.md")))
      .map((d) => d.name);
    expect(bundles).toHaveLength(1);
    const named = /Your skill, ([a-z0-9]+(?:-[a-z0-9]+)*), holds the rules/.exec(String(data.system));
    expect(named, "the step's instruction names the skill it follows").toBeTruthy();
    expect(named![1]).toBe(bundles[0]);
  });

  it("Pin 6: StartNode required + hidden cover", () => {
    const components = oas.$referenced_components as Record<string, Record<string, unknown>>;
    const start = components.start as Record<string, unknown>;
    const meta = (start.metadata as Record<string, unknown>).cinatra as Record<string, unknown>;
    // cinatra#4313: the connected site is the start input `instanceId`, the one
    // name the run's connector-instance binding (cinatra#4220) is derived from.
    expect(meta.required).toEqual([
      "postArtifactId",
      "postRepresentationRevisionId",
      "instanceId",
    ]);
    expect(meta.hidden).toEqual(["cinatra_run_id"]);
  });

  it("Pin 7: EndNode outputs", () => {
    const components = oas.$referenced_components as Record<string, Record<string, unknown>>;
    const end = components.end as Record<string, unknown>;
    const outputs = end.outputs as Array<{ title: string }>;
    const titles = outputs.map((o) => o.title).sort();
    expect(titles).toEqual([
      "addressWritten",
      "approved",
      "postArtifactId",
      "postRepresentationRevisionId",
      "publishedExternalId",
      "publishedUrl",
      "summary",
    ]);
  });
});

describe("blog-wordpress-publish-agent — inline instruction contract", () => {
  it("takes an artifact reference, never raw text and never a blog record", () => {
    expect(skill).toContain("never raw text and never a blog record");
    expect(skill).toContain("the review's projection step reads the artifact's record (artifacts_get)");
    expect(skill).toContain(
      "a step reads the approved revision's words (artifact_content_read)",
    );
    expect(skill).not.toContain("through the tool this package declares");
    // Defensive: the blog-record road's obsolete BackgroundProcessRunStatus
    // string must not come back with it.
    const wrongMatches = skill.match(/status === ["']completed["']/g);
    expect(wrongMatches ?? []).toEqual([]);
  });

  it("reaches no blog record and polls no generation", () => {
    expect(skill).toContain("you never reach a blog record");
    expect(skill).not.toContain("blog_project_get");
    expect(skill).not.toContain("blog_post_publish_wordpress_status");
  });

  it("publishes the approved revision's words, not a draft row's", () => {
    expect(skill).toContain("THE REVISION THE REVIEW APPROVED");
    expect(skill).toContain("postRepresentationRevisionId");
    expect(skill).not.toContain("wordpressDraftGeneration");
    expect(skill).not.toMatch(/post\.wordpressDrafts/);
  });

  it("reaches the site through the site's own catalogue; the draft step creates only a draft, the public step makes only that draft public", () => {
    for (const text of [skill, draftSkill]) {
      expect(text).toContain("wordpress_site_tools_list");
      expect(text).toContain("wordpress_site_tool_write");
      expect(text).not.toContain("wordpress_site_tool_call");
    }
    expect(skill).toContain("PUBLICLY VISIBLE");
    // Nothing reaches the site before the person's decision on the host's
    // publish card, so a decline has nothing to remove and the delete-on-reject
    // call is gone.
    expect(skill).toContain("you run only after the person chose Publish there");
    expect(draftSkill).toContain("you run only after the person chose Publish there");
    expect(skill).not.toContain("blog_post_publish_wordpress_delete");
    expect(draftSkill).not.toContain("blog_post_publish_wordpress_delete");
    // The body is the HTML the skill step wrote, sent unchanged, by the draft step.
    expect(draftSkill).toContain("`postHtml: string` — THE BODY");
    expect(draftSkill).toContain("you convert nothing yourself");
    expect(draftSkill).toContain("When `postHtml` is empty, there is no body the person saw");
    // The public step is given no body: the draft already holds it.
    expect(skill).toContain("You do NOT send the title or the body again");
  });

  it("takes the page's title only from the title the publish card shows, never from the artifact's current state", () => {
    expect(draftSkill).toContain("The post's title is `postTitle`, exactly as given");
    expect(draftSkill).toContain("never take one from a section heading inside `postHtml`");
    // No title on the card: nothing is created.
    expect(draftSkill).toContain("An empty `postTitle` means there is no title the person saw");
    // The draft step is handed no record of the artifact at all, only the
    // title and the HTML the first card shows (not the words a second time).
    expect(titlesOf(stepOf("create_draft").inputs)).toEqual([
      "instanceId",
      "postHtml",
      "postTitle",
      "truncated",
    ]);
    // The title that goes out is the one the cards show: the one edge into each
    // title input comes from the title step's output.
    expect(edgesInto("create_draft").filter((e) => e.endsWith("->postTitle"))).toEqual([
      "post_title.title->postTitle",
    ]);
    expect(edgesInto("publish").filter((e) => e.endsWith("->postTitle"))).toEqual([
      "post_title.title->postTitle",
    ]);
  });

  it("names no pack renderer key: the host's review and publish cards replace the pack screen", () => {
    expect(skill).not.toContain("@cinatra-ai/blog-wordpress-publish-agent:draft-confirm");
    expect(skill).not.toContain("x-renderer");
  });

  it("declares no field renderer: a run never stops on a pack screen", () => {
    const cinatra = (pkg.cinatra ?? {}) as Record<string, unknown>;
    expect(cinatra.fieldRenderers).toBeUndefined();
  });

  it("the draft step's envelopes carry exactly its declared output keys, and the failure envelope is empty", () => {
    const components = oas.$referenced_components as Record<string, Record<string, unknown>>;
    const declared = (components.create_draft.outputs as Array<{ title: string }>).map((o) => o.title).sort();
    expect(declared).toEqual(["draftAddress", "draftPostId", "draftStatus", "summary"]);
    const created = /```json\n([\s\S]*?)\n```/.exec(draftSkill.slice(draftSkill.indexOf("The created envelope")));
    expect(created, "the recipe spells out its created envelope").toBeTruthy();
    expect(Object.keys(JSON.parse(created![1]) as Record<string, unknown>).sort()).toEqual(declared);
    const failed = /```json\n([\s\S]*?)\n```/.exec(
      draftSkill.slice(draftSkill.indexOf("The failure envelope, when no post was created")),
    );
    expect(failed, "the recipe spells out its failure envelope").toBeTruthy();
    const envelope = JSON.parse(failed![1]) as Record<string, unknown>;
    expect(Object.keys(envelope).sort()).toEqual(declared);
    // A failed creation reports no status, no id and no address, so the check
    // behind it can never take it for a draft.
    expect(envelope.draftStatus).toBe("");
    expect(envelope.draftPostId).toBe("");
    expect(envelope.draftAddress).toBe("");
  });

  it("the failure envelope carries exactly the declared output keys, approved, and the empty patch", () => {
    const components = oas.$referenced_components as Record<string, Record<string, unknown>>;
    const declared = (components.publish.outputs as Array<{ title: string }>).map((o) => o.title).sort();
    const tail = skill.slice(
      skill.indexOf("The failure envelope, with a one-line `summary` that names the cause"),
    );
    const block = /```json\n([\s\S]*?)\n```/.exec(tail);
    expect(block, "the recipe spells out its failure envelope").toBeTruthy();
    const envelope = JSON.parse(block![1]) as Record<string, unknown>;
    expect(Object.keys(envelope).sort()).toEqual(declared);
    expect(envelope.approved).toBe(true);
    expect(envelope.addressWritten).toBe(false);
    expect(envelope.publishedUrl).toBe("");
    expect(envelope.publishedExternalId).toBe("");
    expect(envelope.addressPatch).toEqual({
      wordpressPublishedUrl: "",
      wordpressPublishedExternalId: "",
      wordpressPublishedRevisionId: "",
    });
    // The partial envelope (the site returned only an address or only an id)
    // carries the same empty patch, so its write-back writes nothing either.
    const partialTail = skill.slice(skill.indexOf("The partial envelope"));
    const partialBlock = /```json\n([\s\S]*?)\n```/.exec(partialTail);
    expect(partialBlock, "the recipe spells out its partial envelope").toBeTruthy();
    const partial = JSON.parse(partialBlock![1]) as Record<string, unknown>;
    expect(Object.keys(partial).sort()).toEqual(declared);
    expect(partial.addressWritten).toBe(false);
    expect(partial.addressPatch).toEqual(envelope.addressPatch);
  });
});

// cinatra#3564 — THE POINT OF THIS PIN, pinned positively so it cannot quietly
// go away: after the post is published the run writes the published address
// BACK onto the post's artifact. The declaration is what makes it reach the
// artifact at all — an object level with no declared members is asked for
// closed and empty — so the declaration AND the write-back road it feeds are
// both pinned here. Without these three cases the write_address node could be
// deleted and every other case in this file would still pass.
describe("blog-wordpress-publish-agent — the published address reaches the artifact (#3564)", () => {
  type Ref = { $component_ref: string };
  const components = () => oas.$referenced_components as Record<string, Record<string, unknown>>;
  const MEMBERS = [
    "wordpressPublishedExternalId",
    "wordpressPublishedRevisionId",
    "wordpressPublishedUrl",
  ];

  it("the publish step declares its address patch with exactly its three members, all required", () => {
    const outputs = components().publish.outputs as Array<Record<string, unknown>>;
    const patch = outputs.find((o) => o.title === "addressPatch");
    expect(patch, "the publish step declares an addressPatch output").toBeTruthy();
    expect(patch?.type).toBe("object");
    const schema = (patch?.json_schema ?? {}) as {
      type?: string;
      properties?: Record<string, unknown>;
      required?: string[];
    };
    expect(schema.type).toBe("object");
    expect(Object.keys(schema.properties ?? {}).sort()).toEqual(MEMBERS);
    expect([...(schema.required ?? [])].sort()).toEqual(MEMBERS);
  });

  it("a write-back node merges that patch onto the SAME artifact through objects_update", () => {
    const write = components().write_address;
    expect(write, "the flow carries a write_address node").toBeTruthy();
    expect(write.component_type).toBe("ApiNode");
    expect(write.url).toBe("{{CINATRA_BASE_URL}}/api/agents/passthrough");
    expect(write.http_method).toBe("POST");
    const data = write.data as { tool?: string; input?: Record<string, unknown> };
    expect(data.tool).toBe("objects_update");
    // The artifact written to is the one this run was handed — never a new one.
    expect(data.input?.objectId).toBe("{{ postArtifactId }}");
    // The leaf writes the patch only when each of its three members is
    // present and non-empty. A run that published nothing renders the empty
    // patch {}, and that patch still reaches objects_update. objects_update
    // writes nothing for an empty patch (no new version, no history or outbox
    // row) once the host's empty-patch fix is on main; this pin merges after it.
    const leaf = String(data.input?.data ?? "");
    expect(leaf.startsWith("{# pyagentspec-input-hint: {{ addressPatch }} #}")).toBe(true);
    for (const member of MEMBERS) {
      expect(leaf).toContain(`('${member}' in addressPatch and addressPatch['${member}'])`);
    }
    expect(leaf.endsWith("%}{{ addressPatch | tojson }}{% else %}{}{% endif %}")).toBe(true);
  });

  it("the write-back runs after the publish step, before the end, on the publish step's patch", () => {
    const control = (
      oas.control_flow_connections as Array<{ from_node: Ref; to_node: Ref }>
    ).map((e) => `${e.from_node.$component_ref}->${e.to_node.$component_ref}`);
    expect(control).toContain("publish->write_address");
    expect(control).toContain("write_address->end");
    const flows = oas.data_flow_connections as Array<{
      source_node: Ref;
      source_output: string;
      destination_node: Ref;
      destination_input: string;
    }>;
    const patchEdge = flows.find(
      (e) =>
        e.source_node.$component_ref === "publish" &&
        e.source_output === "addressPatch" &&
        e.destination_node.$component_ref === "write_address" &&
        e.destination_input === "addressPatch",
    );
    expect(patchEdge, "the publish step's addressPatch feeds the write-back").toBeTruthy();
  });
});
