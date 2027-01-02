import { IMPORT_STEP_FIXES } from "./import-findings.mjs";
import { KNOWN_BAD_FIXES } from "./known-bad-findings.mjs";

// These declarations are checked even on packages that must omit them.
const viewFix = (action) => `Remove cinatra.views from agents and assistants. Elsewhere ${action}`;
const providerFix = (action) => `Remove cinatra.llmProvider from artifacts. Elsewhere ${action}`;
const uiFix = (action) => `In a connector or artifact, remove the stray cinatra/oas.json. Otherwise ${action}`;

// Some rules report several faults. Their detail names the affected field or file.
export const FIXES = Object.freeze({
  ...IMPORT_STEP_FIXES,
  ...KNOWN_BAD_FIXES,
  "files.too-many-entries": "Reduce the package to at most 20,000 files.",
  "files.file-too-large": "Shrink each oversized file to at most 64 MiB or omit it if unused.",
  "files.total-too-large": "Reduce the combined size of the files to at most 128 MiB.",
  "files.unsafe-path": "Use a relative path with plain names separated by single forward slashes and no drive prefix, dot segments, backslashes or control characters.",
  "files.path-too-long": "Shorten the folders or the name of the file, so that its path takes at most 100 bytes, or has a folder of at most 147 bytes with at most 100 bytes behind it.",
  "manifest.library-not-in-package": "Build the library into the start file and take it out of dependencies, or ship it in node_modules of the package.",
  "manifest.start-file-not-built": "Build the start file and point cinatra.serverEntry at the built file, for example ./register.mjs.",
  "install.lifecycle-script": "Delete the named install script from the listed package.json.",
  "install.machine-code": "Leave binding.gyp, .node files and compiled programs out of the package.",
  "connector.setup-page-only-in-image": 'Describe the setup page in the manifest: cinatra.uiSurface "schema-config" with cinatra.configSchema.',
  "flow.compile-refused": "Correct what the message names in cinatra/oas.json: the installation compiles the flow before it takes the package.",
  "secrets.key-in-package": "Delete the token or key from the reported line of the listed file and revoke it where it was issued.",
  "check.package-unreadable": "Put a package.json that holds a JSON object at the root, correct every package.json and code file that does not parse, and flatten anything nested very deeply. The message names the cause.",

  "archive.invalid-archive": "Pack the package again with npm pack and use the new archive as it is.",
  "archive.extended-header": "Pack the package again with npm pack, with file and folder names that are short and in ASCII.",
  "archive.no-files": "Add the files of the package, with its package.json, and pack it again with npm pack.",
  "archive.unsafe-path": "Give every file and folder a relative path with plain names, without backslashes, drive letters, control characters or dot segments, and pack again with npm pack.",
  "archive.name-not-ascii": "Rename the file or folder with ASCII characters only and pack again with npm pack.",
  "archive.outside-package": "Keep every entry of the archive inside the folder package/, as npm pack does.",
  "archive.path-too-deep": "Shorten the path to at most 64 parts and pack again with npm pack.",
  "archive.path-conflict": "Give every entry a path of its own, not used twice and not both as a file and as a folder, and pack again with npm pack.",
  "archive.too-many-entries": "Reduce the files and folders of the archive to at most 20,000 entries.",
  "archive.entry-type": "Ship only regular files and folders, with real files in place of links and other special entries, and pack again with npm pack.",
  "archive.file-too-large": "Shrink or leave out each file larger than 64 MiB and pack again with npm pack.",
  "archive.total-too-large": "Reduce the files of the package to at most 128 MiB together and pack again with npm pack.",
  "archive.expanded-too-large": "Keep the files of the package at 128 MiB together or less and pack it again with npm pack.",
  "archive.input-too-large": "Reduce the package so that its compressed archive is at most 128 MiB.",
  "packlist.forbidden-file": "Keep the reported file out of the published package: name in files of package.json only what the extension needs, or list the file in .npmignore.",
  "packlist.no-files-allowlist": "Add files to package.json with the folders and files that the package publishes.",
  "packlist.pack-dry-run-failed": "Run npm pack --dry-run in the package folder and correct what it reports. Without npm's list, what the package publishes cannot be checked.",
  "readme.section-contract": "Use 250–2500 bytes of Markdown with no HTML or frontmatter. Include only a # title, a plain paragraph, optional ## Works with (one or more bullets) and ## Capabilities (two or more bullets).",

  "assistant.chat-manifest-field": "Remove cinatra.views. In an agent, remove only the component key from each reported fieldRenderers entry. In a connector, skill or artifact, remove cinatra.fieldRenderers.",
  "assistant.chat-port": "Remove cinatra.requestedHostPorts from artifacts. Elsewhere remove every occurrence of the named port from cinatra.requestedHostPorts.",
  "assistant.chat-provider": "In an agent, leave the reported program file out of the package. Elsewhere remove every registration of the named capability from the reported file.",
  "border.connector-declares-produces": "Remove produces from cinatra in package.json and from metadata.cinatra in cinatra/oas.json.",
  "border.connector-claims-artifact": "Remove cinatra.artifact from the connector, even if its value is null.",
  "border.connector-requests-artifact-writing-port": "Remove every occurrence of the named writing port from cinatra.requestedHostPorts.",
  "border.connector-creates-artifact": "Remove every mention of the named road from the reported file and let a step of an agent create the artifact.",
  "border.connector-writes-object": "Remove the reported write from the connector and let a step of the agent store what it produced.",
  "border.connector-floor-stale": "Remove the named entry from the application's list of known findings, or lower its number to the count in the message.",
  "connector.starts-agent": "Remove content editor dispatch references and rename any unrelated contentEditorDispatch identifiers or strings.",
  "connector.calls-chat-route": "Remove all fetch calls to both chat routes, /api/chat and /api/assistants/chat.",
  "connector.asks-model": "Remove the named library, host or model service from this connector and let an agent with a skill do the work that needs a model. Only a connector that is the connection to a model provider declares cinatra.llmProvider.",
  "connector.undeclared-skill": "Take the skill out of the connector, where an installation refuses it. Publish it as an extension of kind skill of its own.",
  "ctx-ports.undocumented-access": "In the server entry file and the files it re-exports, use only abiVersion, packageName and the host ports the message lists on ctx. Give any other object named ctx in those files another name.",
  "env-ban.direct-process-env-access": "Read no environment variable in the reported file. Read configuration and credentials through ctx.settings or ctx.secrets and declare an environment variable that overrides one in cinatra.envOverrides.",
  "fs-ban.direct-filesystem-access": "Remove the import of fs or fs/promises, with or without node:, from the reported file. Write logs through ctx.logger and keep data through a host port.",
  "flow.environment-placeholder": "Keep only {{CINATRA_BASE_URL}} as an environment placeholder. Pass other values as flow inputs such as {{name}}. An input written in all capitals as {{NAME}} still counts as an environment placeholder.",
  "flow.catch-node-or-reserved-name": "Remove runtime catch nodes. To allow a step to fail, declare metadata.cinatra.optional on the step. Rename ids and component keys that start with cinatra_optional_.",
  "flow.model-step-data-as-text": "In cinatra/oas.json, write the data of the named step as an object instead of one text. Write the provider and the capability it needs in its cinatra_llm settings without a template. A template can stand in the other values.",
  "flow.model-step-without-model": "In cinatra/oas.json, write the data of the named step as an object and add cinatra_llm to it, an object with the preferredProvider, the preferredModel and any capabilityRequired that metadata.cinatra.llm of the flow states.",
  "flow.model-step-without-toolboxes": "In cinatra/oas.json, write the data of the named step as an object and add toolbox_ids to it, a list of the toolboxes that metadata.cinatra.toolboxes of the flow names.",
  "flow.step-tools-invalid": "In cinatra/oas.json, keep metadata.cinatra.tools only on steps that call the model, as a list of different tool names in lower case without blanks, and give each of these steps its own id. Remove it from every other step.",
  "flow.step-inputs-not-as-used": "In cinatra/oas.json, let the inputs of the named step hold each name that a plain placeholder like {{ name }} uses in its address, data, query or headers, and no other name. Connect each input you add with a DataFlowEdge or give it a default. For a value used only in a longer expression, add the comment {# pyagentspec-input-hint: {{ name }} #} beside it.",
  "flow.placeholder-condition-form": "In cinatra/oas.json, write the condition in the named placeholder as {{ a if c else b }}, without a question mark and a colon. For a name used only there that the step lists in its inputs, add the comment {# pyagentspec-input-hint: {{ name }} #} beside it.",
  "flow.number-default-whole": "In cinatra/oas.json, give the named property the type integer, or a default with a fraction such as 0.5.",
  "flow.run-id-not-supplied": "In cinatra/oas.json, declare cinatra_run_id in the inputs of both the flow and the start step, declare agent_run_id in the inputs of the named step, and connect the two with a DataFlowEdge. Or give the input agent_run_id of the named step a default and remove each other DataFlowEdge into it.",
  "flow.output-without-source": "In cinatra/oas.json, connect the named output of the end step with a DataFlowEdge from the step that makes the value, and name in source_output an output that this step has. Or remove the output from the end step and from the flow.",
  "flow.address-outside": "In cinatra/oas.json, let the url of the named toolbox start with {{CINATRA_BASE_URL}} or with /. An agent reaches an outside system through the tools of a connector. Write another agent of the same application as a FlowNode that holds its flow, not as an A2AAgent.",
  "flow.model-step-without-agent-id": "In cinatra/oas.json, write the data of the named step as an object and add agent_id to it, the short name of the agent as a text.",
  "flow.agent-called-over-a2a": "In cinatra/oas.json, write the other agent as a FlowNode that holds its flow, in place of the A2AAgent and the step that calls it.",
  "flow.model-settings-form": "In cinatra/oas.json, let metadata.cinatra.llm of the flow hold only preferredProvider, preferredModel and capabilityRequired, with values the message allows. A preferredModel, and the capability media_input, need a preferredProvider beside them.",
  "flow.optional-step-form": "In cinatra/oas.json, write metadata.cinatra.optional of the named step as an object with tolerates, a list with could_not_run and, if the step may report a failure, reported_failure, and defaults, an object with a value for each output that a later step reads. A reason of up to 200 characters is allowed.",
  "flow.input-step-form": "In cinatra/oas.json, write the named step as an InputMessageNode with exactly one output, of the type string. Give each of its inputs its own title of letters, digits and underscores that does not start with a digit. A step with inputs has no message_template.",
  "flow.hidden-input-not-supplied": "In cinatra/oas.json, give the named input a default in the inputs of the flow and of the start step. Or let setup ask for it: move it from hidden to required in metadata.cinatra of the start step. Or remove an input that nothing uses.",
  "flow.old-field": "In cinatra/oas.json, remove the named field. At the root, component_type names the kind of the document. Write the instructions of an agent in the system_prompt of its Agent component.",
  "flow.agent-step-field-invalid": "In cinatra/oas.json, correct the named field in metadata.cinatra of the step. hitlOwnedBy is childAgent or self, requiresApproval is true or false without quotation marks, and a2uiSurfaceIdOverride stands only beside hitlOwnedBy with the value childAgent.",
  "flow.reference-without-target": "In cinatra/oas.json, correct the name in $component_ref, or add the named component to the $referenced_components of the innermost flow around the reference that has its own $referenced_components. Such a flow does not see the components of a flow around it.",
  "flow.node-listed-twice": "In cinatra/oas.json, list the named step once in the nodes of the flow. To run a step again, connect it with a ControlFlowEdge.",
  "flow.start-step-not-one": "In cinatra/oas.json, keep exactly one StartNode in the $referenced_components at the top of the file and point start_node to it with $component_ref.",
  "flow.end-step-not-one": "In cinatra/oas.json, keep exactly one EndNode in the $referenced_components at the top of the file and lead every way through the flow to it.",
  "flow.model-step-not-read": "In cinatra/oas.json, move the named step into the $referenced_components at the top of the file and reference it with $component_ref.",
  "flow.visible-input-not-asked": "In cinatra/oas.json, put the start step in the $referenced_components at the top of the file, point start_node to it with $component_ref and list the named input in metadata.cinatra.required on that step. Or give the input a default in the inputs of both the flow and the start step.",
  "flow.review-targets-not-supplied": "In cinatra/oas.json, make the named review step an InputMessageNode in the $referenced_components at the top of the file and list it in the nodes of the flow with $component_ref. Declare its targets input in the inputs of both the flow and the start step in $referenced_components, or in the inputs of the review step with metadata.cinatra.surfaceGateInputs set to true on that step.",
  "hygiene.internal-hostname-reference": "Remove the internal host or address that the named pattern matches from the reported file. In an example, write a made-up host such as example.com.",
  "hygiene.private-repo-reference": "Remove the name of the repository from the reported file. It is not public, so a reader cannot open it.",
  "imports.core-internal": "Remove every import of an @/ path from the reported file, type imports included, and reach the application through the ports of register(ctx).",
  "imports.deep-dist": "Import the package by one of the subpaths that its exports declare, not by a path with dist/.",
  "imports.undeclared-sdk-subpath": "Import only a subpath that @cinatra-ai/sdk-extensions or @cinatra-ai/sdk-ui declares in its exports. The message lists them.",
  "imports.non-sdk-first-party": "Remove the import of the named package. Of the @cinatra-ai packages, import only @cinatra-ai/sdk-extensions, @cinatra-ai/sdk-ui, the package itself and a host-served module written exactly as the message names it.",
  "flow.name-defined-twice": "Give each of the components under the named key of $referenced_components its own name, and change the $component_ref entries that mean it.",
  "flow.publish-list-row": "File what the flow publishes as an item and give the publish card that item in a row of kind artifacts. Remove its rows of kind list.",
  "flow.step-reached-again": "Connect the steps so that one run reaches the named review or publish step only once. If the flow has to come back to it, have it recorded, with an issue and the reason, under returns in scripts/audit/lifecycle-content-gate.recorded.json in the change of cinatra-ai/cinatra that pins this commit.",
  "flow.two-steps-of-one-kind": "Put all parts of the item into one whole revision with one review step and one publish step. If the two named steps carry different items, have it recorded, with an issue and the reason, under pairs in scripts/audit/lifecycle-content-gate.recorded.json in the change of cinatra-ai/cinatra that pins this commit.",
  "flow.publish-step-without-item": "File the item and give the named publish step a row of kind artifacts with it. If the step releases no item, have it recorded, with an issue and the reason, under withoutItem in scripts/audit/lifecycle-content-gate.recorded.json in the change of cinatra-ai/cinatra that pins this commit.",
  "flow.publish-item-not-filled": "Declare the named input of the publish step as a list of items and fill it with a data edge of the flow. The publish card shows nothing for a row that no edge fills.",
  "flow.publish-item-not-sent": "Use the named input in the call of the publish step, so that it sends the item that its card shows. If the call names the item in another way, have it recorded, with an issue and the reason, under notSent in scripts/audit/lifecycle-content-gate.recorded.json in the change of cinatra-ai/cinatra that pins this commit.",
  "imports.host-peer-value-import": "Remove cinatra.serverEntry from agents and artifacts and omit program files from agents. Elsewhere, remove runtime imports, re-exports and require calls for this package. Use import type for types and the register context for values.",
  "imports.sharing-panels-in-extension": "In an agent, omit the program file. Elsewhere remove all imports, re-exports and require calls for the sharing panels. The application draws the Sharing tab.",

  "roles.artifact-display-outside-artifact": "Remove cinatra.artifact from this package and declare the display in an artifact extension.",
  "roles.artifact-claim-outside-artifact": "Move the cinatra.artifact type claim to an artifact extension.",
  "roles.dashboard-contribution-outside-artifact": "Move cinatra.dashboardContribution to an artifact extension.",
  "roles.setup-surface-outside-connector": "Remove cinatra.uiSurface from this package.",
  "roles.setup-page-file-outside-connector": "Move the setup page path out of this package and into a connector.",
  "roles.setup-page-export-outside-connector": "List explicit subpaths in exports without patterns or folder mappings. Omit ./setup-page, ./settings-page and ./skills-settings-page.",
  "roles.step-screen-component-declared": "Remove cinatra.fieldRenderers from this package. The step belongs to an agent.",
  "roles.step-screen-component-in-artifact": "Remove cinatra.fieldRenderers from this package. The step belongs to an agent.",
  "roles.host-run-code-declared-in-agent": "Remove the reported tools, serverEntry or views declaration. In a reported fieldRenderers entry, remove only the component key. If fieldRenderers is not a list, remove the malformed declaration.",
  "roles.migrations-dir-declared-in-agent": "Remove cinatra.migrationsDir from the agent.",
  "roles.ui-import-in-agent-skill-or-workflow": uiFix("leave the program file out of an agent. In a skill or workflow, remove imports and re-exports of the named UI package."),
  "roles.program-file-in-agent": "If the package is not an agent, remove cinatra/oas.json. Otherwise leave the reported file out of the package.",
  "roles.extension-tool-step": "Use valid JSON for the flow and step data, give tools plain names and replace extension_tool calls with host steps or connector tools.",
  "roles.ui-dependency-in-agent-skill-or-workflow": uiFix("use dependency objects and bundle name lists that omit UI packages and their aliases."),
  "roles.hitl-declaration-outside-agent": "Remove cinatra.fieldRenderers from this package. Declare the step in an agent without a screen component.",
  "roles.primitive-copy-in-agent-skill-or-workflow": uiFix("remove the copied design primitive from the package."),
  "roles.screen-file-in-skill-or-workflow": "Remove the reported screen file from the skill or workflow.",

  "manifest.missing": "Add a cinatra object to package.json with the appropriate kind and its required settings.",
  "manifest.package-identity": "Give package.json a nonblank name and version, such as 0.1.0. Name a connector or artifact @<vendor>/<name>, each part starting with a small letter or digit and holding only small letters, digits and hyphens.",
  "manifest.kind-missing-or-unknown": "Set cinatra.kind to agent, connector, artifact or skill and include the files and settings required for that kind.",
  "manifest.kind-retired": "Set cinatra.kind to agent, connector, artifact or skill and include the files and settings required for that kind.",
  "manifest.file-name-case": "Rename a permitted file or folder to match the exact path shown, including capitals, or correct the name in the import. Omit forbidden files and remove a misnamed cinatra/oas.json if the package is not an agent.",
  "manifest.license-missing": "Set license in package.json to the package’s license and include its matching text in LICENSE.",
  "manifest.license-list": "Write the licenses as one expression in package.json, such as MIT OR ISC.",
  "manifest.license-file-missing": "Include a nonblank LICENSE file at the package root and point any SEE LICENSE IN reference to it.",
  "manifest.license-entry-refused": 'Write "license" as one short name or SPDX expression, or write "UNLICENSED" or "SEE LICENSE IN <file>" alone.',
  "manifest.license-text-not-confirmed": "Put the unchanged standard text of the declared license in a top-level LICENSE file.",
  "manifest.license-text-of-another-license": "Make the license name in package.json and the standard text in LICENSE agree.",
  "manifest.sdk-abi-range-malformed": "Remove cinatra.sdkAbiRange from artifacts. For other kinds use a supported range such as ^2.",
  "manifest.sdk-abi-range-missing": "Declare the SDK major version the package supports in cinatra.sdkAbiRange, for example ^2.",
  "manifest.dependencies-malformed": "List each dependency once in cinatra.dependencies and exclude this package. Use entries like {\"packageName\":\"other\",\"edgeType\":\"runtime\",\"requirement\":\"required\",\"versionConstraint\":{\"kind\":\"exact\",\"version\":\"1.0.0\"}}.",
  "manifest.dependency-kind-retired": "Remove the optional retired kind from the dependency or replace it with its current kind.",
  "manifest.agent-dependencies-invalid": "Correct cinatra.agentDependencies so that it maps names of other packages to nonempty version ranges and, if cinatra.dependencies exists, each of them is listed there as required and not as a peer. Remove the map only if cinatra.dependencies states every needed package.",
  "manifest.dependency-git-reference": 'In the versionConstraint of the named dependency, replace the Git reference with a version or a range, such as {"kind":"exact","version":"1.0.0"} or {"kind":"semver-range","range":"^1.0.0"}.',
  "manifest.requested-host-ports-unknown": "Remove cinatra.requestedHostPorts from artifacts. Elsewhere list only ports allowed for the package, using [] for none.",
  "manifest.migrations-retired": "Remove cinatra.migrations from package.json. A connector or skill that changes the database ships node-pg-migrate modules in a folder named in cinatra.migrationsDir instead.",
  "manifest.migrations-folder-invalid": "Point cinatra.migrationsDir, written with forward slashes, to a folder of the package that ships only migrations named ext_<scope>_<name>__NNNN_<description>.mjs, each number once, or remove the field.",
  "manifest.server-entry-unresolved": "Remove cinatra.serverEntry from agents and artifacts. In a connector or skill, remove any stray cinatra/oas.json and point serverEntry and any matching export directly to a shipped code file such as ./src/index.js.",
  "manifest.first-party-dependency": "Remove the package from dependencies, peerDependencies and optionalDependencies. Declare any extension dependency in cinatra.dependencies.",
  "manifest.config-schema-invalid": 'Correct the setting named in the message. A minimal valid schema is {"fields":[{"kind":"text","key":"name","label":"Name"}]}. If no settings form is needed, remove both cinatra.configSchema and cinatra.uiSurface.',
  "manifest.sdk-copy-in-package": "Remove the host package from dependencies and exclude bundled copies. Use a peer declaration only for permitted SDK packages. Agents, skills, workflows and any package with a cinatra/oas.json must omit UI dependencies even as peers.",
  "manifest.context-slots-invalid": "Use a contextSlots list and correct the reported slot or remove it from the list.",
  "manifest.context-slot-fit": "Correct the line in parentSatisfiedContextSlots, or the context slot it names, as the sentence says.",
  "manifest.logo-malformed": "Set cinatra.logo to a nonblank relative path to an SVG file.",
  "manifest.logo-not-svg": "Export the logo as SVG and point cinatra.logo to the .svg file.",
  "manifest.logo-escapes-package": "Place the logo inside the package and point cinatra.logo directly to it.",
  "manifest.logo-unresolved": "Ship a readable SVG file at the exact path in cinatra.logo.",
  "manifest.logo-too-large": "Shrink the SVG logo to at most 16 KiB.",
  "manifest.logo-not-shown": "Export a valid SVG using only supported shapes, gradients and attributes without external references.",
  "manifest.logo-out-of-scope": "Include the declared SVG in the published files and remove any matching exclusion.",

  "manifest.agent-entrypoint": "Leave cinatra.entrypoint out, and put the definition of the agent in cinatra/oas.json.",
  "manifest.agent-field-invalid": "Write the named field in the cinatra block of package.json with a value of the form that the finding states.",
  "manifest.agent-graph-not-in-package": "Leave cinatra.executionProvider out, and describe what the agent does as a flow in cinatra/oas.json.",
  "manifest.agent-top-level-dependencies": "Take dependencies out of package.json, and list the extensions that the agent needs in cinatra.dependencies.",
  "manifest.agent-missing-oas": "Move an old definition in cinatra/agent.json or agent.json to cinatra/oas.json; do not only delete it. With no definition at all, ship valid JSON at cinatra/oas.json.",
  "manifest.agent-oas-invalid-json": "Write cinatra/oas.json as a valid JSON file.",
  "manifest.agent-oas-unpublished": "Include cinatra/oas.json in the published files and remove any matching exclusion.",
  "manifest.agent-assistant-config-unpublished": "Include cinatra/config.json in the published files and remove any matching exclusion.",
  "manifest.agent-assistant-config-invalid": "Repair the JSON in cinatra/config.json. For an assistant adapt {\"formatVersion\":1,\"assistant\":{\"abiVersion\":1,\"displayName\":\"Helper\",\"preferredTag\":\"helper\",\"persona\":\"Help\",\"skillBundle\":[],\"launch\":{\"kind\":\"local\"},\"delivery\":{\"kind\":\"host-runtime\"}}}.",
  "manifest.agent-assistant-executor-exclusive": "Remove the access block from the assistant’s cinatra/config.json.",
  "manifest.agent-assistant-without-oas": "Ship the flow of the agent as cinatra/oas.json in the published files. An assistant without a flow cannot be installed yet.",
  "manifest.agent-llm-requirements-malformed": "List one or more objects in cinatra.llmRequirements with only preferredProvider (a lowercase id like example-ai), capabilityRequired from the listed options, or both.",
  "manifest.agent-llm-requirements-missing": "Add cinatra.llmRequirements to package.json with one item for each different need the flow states in metadata.cinatra.llm or in the cinatra_llm settings of a model step, holding the preferredProvider, the capabilityRequired or both as they stand there.",
  "manifest.agent-llm-requirements-differs": "Make cinatra.llmRequirements in package.json state the needs that cinatra/oas.json states, one item for each different pair of preferredProvider and capabilityRequired, or remove it if the flow states none.",
  "manifest.connector-missing-access-config": "Ship cinatra/config.json with formatVersion 1 and exactly one of access.scope.default or access.scope.only.",
  "manifest.connector-access-config-invalid-json": "Write cinatra/config.json as a JSON object with formatVersion 1 and exactly one of access.scope.default or access.scope.only.",
  "manifest.connector-access-config-format-version": "Set formatVersion to the number 1 in cinatra/config.json.",
  "manifest.connector-access-config-scope-xor": "Give access.scope exactly one of default or only.",
  "manifest.connector-access-config-invalid": "In cinatra/config.json keep only formatVersion, access and protected at the top, only scope in access and only default or only in access.scope. Use user, project, team, organization, workspace or admin as the scope and true or false for protected.",
  "manifest.connector-fixed-scope": "In cinatra/config.json declare the fixed scope that the finding names, in access.scope.only and without access.scope.default.",
  "manifest.connector-start-file-missing": 'Name the start file of the connector in cinatra.serverEntry. Only a connector that comes with the image of the application declares cinatra.uiSurface "bundled-react" instead.',
  "manifest.connector-visibility": "Remove cinatra.visibility from package.json and declare the scope of the connector in cinatra/config.json.",
  "manifest.skill-not-in-package": "Put the skill at skills/<name>/SKILL.md, and include the folder skills in the published files.",
  "manifest.skill-more-than-one": "Keep one skill in the package. Publish each other skill as an extension of its own and name it in cinatra.dependencies where it is needed.",
  "manifest.skill-file-at-another-place": "Take the reported SKILL.md out of the package, or give it another name if the skill refers to it. The one skill of the package stands at skills/<name>/SKILL.md.",
  "manifest.skill-head-invalid": 'Start SKILL.md with a head between two lines "---" that gives name and description, with no key but name, description, license, allowed-tools, metadata and compatibility. End the lines with a line feed alone, not with a carriage return and a line feed.',
  "manifest.skill-name-mismatch": "Give the folder of the skill and the name in the head of SKILL.md the same name.",
  "manifest.skill-too-long": "Keep SKILL.md at 499 lines or fewer when its last line ends with a line feed, at 500 without one, and move the detail into files of the skill that it names.",
  "manifest.skill-reference-missing": "Add each named file to the folder of the skill, or take the reference out of SKILL.md.",
  "manifest.skill-too-large": "Keep the files in the folder of the skill under 30 MiB together.",
  "manifest.skill-package-name": "Name the package @<vendor>/<name>, each part with small letters, digits and hyphens only, and a letter or digit first.",
  "manifest.skill-role-invalid": "Set cinatra.skillRole to injectable, matcher or internal, or leave it out.",
  "manifest.skill-in-another-kind": "Take the SKILL.md out of the package. Publish the skill as an extension of kind skill of its own and name it in cinatra.dependencies where it is needed.",
  "manifest.connector-connection-fields": "Follow the stated format or omit the invalid field, including the whole category if necessary. For setup pages keep a valid settingsOwner such as person.",
  "manifest.connector-settings-owner-advisory": "Declare who owns the settings in cinatra.settingsOwner, for example person.",
  "manifest.webhooks-shape": "List one or more objects in cinatra.webhooks.hooks with distinct kebab-case ids, handler paths like ./src/post and factory identifiers.",

  "manifest.artifact-extraneous-keys": "Remove the listed keys from the artifact’s cinatra object.",
  "manifest.artifact-sdk-abi-range-present": "Remove sdkAbiRange from the top level of the artifact’s cinatra object.",
  "manifest.artifact-descriptor-invalid": "Set cinatra.artifact.accepts to match the content, such as {\"file\":{\"mimeTypes\":[\"text/plain\"]}} or {\"dashboard\":true}. Remove unknown keys and repair or omit invalid optional sections such as objectTypes.",
  "manifest.artifact-ui-shape": "Use an object with abiVersion 1, sdkAbiRange \"^2.33.0\" and a nonempty renderers map or registryItems list.",
  "manifest.artifact-ui-extraneous-key": "Remove the unexpected keys listed for cinatra.artifact.ui.",
  "manifest.artifact-ui-abi-version": "Set cinatra.artifact.ui.abiVersion to the number 1.",
  "manifest.artifact-ui-sdk-abi-range": "Set cinatra.artifact.ui.sdkAbiRange to a range that includes the current SDK ABI, such as ^2.33.0.",
  "manifest.artifact-ui-empty": "Add a nonempty registryItems list or a renderers map with at least one exported renderer.",
  "manifest.artifact-ui-renderers-empty": "Map a supported slot such as detail to an exported renderer with entry and propsApiVersion 1.",
  "manifest.artifact-ui-exports-invalid": "Keep only explicit subpaths at the top of exports and map each renderer directly to its file under its path without the .ts or .tsx suffix.",
  "manifest.artifact-ui-unknown-slot": "Use detail, preview or listRow for an exported renderer with entry and propsApiVersion 1.",
  "manifest.artifact-ui-renderer-shape": "Use an object with propsApiVersion 1 and entry pointing to a shipped file like ./src/detail.tsx exported as ./src/detail.",
  "manifest.artifact-ui-renderer-ports": "Keep only entry, propsApiVersion and optional representations on the renderer.",
  "manifest.artifact-ui-entry-uncontained": "Point entry to a shipped file like ./src/detail.tsx and export it directly under its path without the .ts or .tsx suffix.",
  "manifest.artifact-ui-entry-unresolved": "Point entry to a shipped file like ./src/detail.tsx and export it directly under its path without the .ts or .tsx suffix.",
  "manifest.artifact-ui-entry-out-of-scope": "Include the renderer module in the published files and remove any matching exclusion.",
  "manifest.artifact-ui-exports-missing": "Set entry to the actual renderer file and add an exports map from its path without the .ts or .tsx suffix to that file.",
  "manifest.artifact-ui-entry-not-exported": "Point entry to the actual file and export it directly under its path without the .ts or .tsx suffix, such as ./src/detail for ./src/detail.tsx.",
  "manifest.artifact-ui-props-api-version": "Set the renderer’s propsApiVersion to a positive integer.",
  "manifest.artifact-ui-representations": "Give representations a nonempty list of nonempty MIME pattern strings.",
  "manifest.artifact-ui-registry-items-shape": "List at least one item with a unique name such as my-item (lowercase letters or digits, joined by single hyphens), an entry like ./src/item.tsx for a shipped file, type registry:ui or registry:lib and a description.",
  "manifest.artifact-ui-registry-item-shape": "Give the item a unique name such as my-item (lowercase letters or digits, joined by single hyphens), an entry like ./src/item.tsx for a shipped file, type registry:ui or registry:lib and a description.",
  "manifest.artifact-ui-registry-item-extraneous-key": "Keep only name, entry, type and description on the registry item.",
  "manifest.artifact-ui-registry-item-name": "Use a unique name made of lowercase letters or digits with single hyphens between groups.",
  "manifest.artifact-ui-registry-item-duplicate-name": "Use a unique name made of lowercase letters or digits with single hyphens between groups.",
  "manifest.artifact-ui-registry-item-entry-uncontained": "Point the item entry directly to a shipped file such as ./src/item.tsx.",
  "manifest.artifact-ui-registry-item-entry-unresolved": "Point the registry item entry to an existing file in the package.",
  "manifest.artifact-ui-registry-item-entry-out-of-scope": "Include the registry item file in the published files and remove any matching exclusion.",
  "manifest.artifact-ui-registry-item-type": "Set the registry item type to registry:ui or registry:lib.",
  "manifest.artifact-ui-registry-item-description": "Describe the registry item in a nonempty string.",

  "manifest.chat-views-shape": viewFix("use an object with abiVersion 1 and a nonempty entries list of views."),
  "manifest.chat-views-extraneous-key": viewFix("keep only abiVersion and entries in cinatra.views."),
  "manifest.chat-views-abi-version": viewFix("set cinatra.views.abiVersion to the number 1."),
  "manifest.chat-views-empty": viewFix("list at least one view with a unique viewType, a shipped entry and propsApiVersion 1."),
  "manifest.chat-views-entry-shape": viewFix("use an object with a unique viewType like chart, an entry like ./src/chart.js for a shipped file and propsApiVersion 1."),
  "manifest.chat-views-entry-extraneous-key": viewFix("keep only viewType, entry and propsApiVersion on the view."),
  "manifest.chat-views-viewtype": viewFix("use a unique viewType made of lowercase letters or digits with single underscores between groups."),
  "manifest.chat-views-duplicate-viewtype": viewFix("use a unique viewType made of lowercase letters or digits with single underscores between groups."),
  "manifest.chat-views-entry-path": viewFix("point the view entry directly to a shipped file such as ./src/chart.js."),
  "manifest.chat-views-entry-unresolved": viewFix("point the view entry to an existing file in the package."),
  "manifest.chat-views-entry-out-of-scope": viewFix("include the view module in the published files and remove any matching exclusion."),
  "manifest.chat-views-props-api-version": viewFix("set the view’s propsApiVersion to a positive integer."),

  "manifest.llm-provider-shape": providerFix("omit an unused cinatra.llmProvider or use an object with abiVersion 2, provider, capabilities, models and boolean defaultCapable and wizardEligible flags."),
  "manifest.llm-provider-extraneous-key": providerFix("remove the listed unexpected keys from cinatra.llmProvider."),
  "manifest.llm-provider-abi-version": providerFix("set cinatra.llmProvider.abiVersion to the number 2."),
  "manifest.llm-provider-flag-type": providerFix("use booleans for both flags and set wizardEligible to false unless defaultCapable is true."),
  "manifest.llm-provider-wizard-subset": providerFix("set wizardEligible to false unless defaultCapable is true."),
  "manifest.llm-provider-skill-delivery-transport": providerFix("choose hosted_shell, system_prompt_inline or provider_container for skillDeliveryTransport."),
  "manifest.llm-provider-provider": providerFix("use 1–64 characters in total for provider, with lowercase letters or digits in groups separated by single hyphens."),
  "manifest.llm-provider-capabilities-shape": providerFix("set capabilities to an object with boolean media_input and function_tools flags and a native_mcp object with status native, unsupported or dormant."),
  "manifest.llm-provider-capabilities-missing": providerFix("supply the missing boolean media_input or function_tools flags and any missing native_mcp object with status native, unsupported or dormant."),
  "manifest.llm-provider-capabilities-extraneous-key": providerFix("remove the unexpected keys from the provider’s capabilities object."),
  "manifest.llm-provider-capability-flag": providerFix("set media_input and function_tools to boolean values."),
  "manifest.llm-provider-native-mcp-shape": providerFix("give native_mcp an object with status set to native, unsupported or dormant."),
  "manifest.llm-provider-native-mcp-extraneous-key": providerFix("keep only status and optional transports and approval in native_mcp."),
  "manifest.llm-provider-native-mcp-status": providerFix("set native_mcp.status to native, unsupported or dormant."),
  "manifest.llm-provider-native-mcp-transports": providerFix("list at least one transport in native_mcp.transports and use nonempty strings throughout."),
  "manifest.llm-provider-native-mcp-approval": providerFix("set native_mcp.approval to auto_execute, approval_required or unsupported."),
  "manifest.llm-provider-models-shape": providerFix("use a models object with a nonempty allowed list of nonempty model ids and a default from that list."),
  "manifest.llm-provider-models-extraneous-key": providerFix("keep only default and allowed in models."),
  "manifest.llm-provider-models-allowed": providerFix("list nonempty model id strings in models.allowed and include the default model."),
  "manifest.llm-provider-models-default": providerFix("choose a nonempty model id string from models.allowed for models.default."),
  "manifest.llm-provider-models-default-not-allowed": providerFix("choose a default model from models.allowed."),
});

const fallback = "Review the reported problem and correct it in the extension.";

function field(finding, key) {
  try {
    return finding?.[key];
  } catch {
    return undefined;
  }
}

function nonblank(value, otherwise) {
  return typeof value === "string" && value.trim() ? value : otherwise;
}

function entry(finding) {
  const rule = nonblank(field(finding, "rule"), "unknown");
  const level = field(finding, "severity");
  // This rule's file field is a key of path and specifier, not a file; its path stands in sourceFile.
  const file = field(finding, rule === "imports.sharing-panels-in-extension" ? "sourceFile" : "file");
  const line = field(finding, "line");
  return {
    rule,
    severity: ["warning", "advisory", "info"].includes(level) ? "warning" : "error",
    ...(typeof file === "string" ? { file } : {}),
    ...(Number.isSafeInteger(line) && line >= 1 ? { line } : {}),
    message: nonblank(field(finding, "detail"), "The check reported a problem without details."),
    fix: nonblank(FIXES[rule], fallback),
  };
}

// String comparisons use UTF-16 code units. No file precedes any file, no line precedes line 1.
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function order(a, b) {
  return Object.hasOwn(a, "file") - Object.hasOwn(b, "file") ||
    compare(a.file ?? "", b.file ?? "") ||
    (a.line ?? 0) - (b.line ?? 0) ||
    compare(a.rule, b.rule) ||
    compare(a.message, b.message) ||
    compare(a.severity, b.severity);
}

/** Return a new ordered list, keeping one entry for every raw finding. */
export function formatFindings(findings) {
  if (!Array.isArray(findings)) throw new TypeError("Expected an array of findings.");
  return Array.from(findings, entry).sort(order);
}
