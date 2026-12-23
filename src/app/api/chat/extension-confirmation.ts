export function buildExtensionImplementationConfirmationPolicy(): string {
  return (
    "\n\nExtension implementation confirmation policy:\n" +
    "- Discovery and planning are allowed without confirmation: list/read existing agents, search the marketplace, and inspect examples.\n" +
    "- Before you implement a new Cinatra agent or any other Cinatra extension, double-check in the conversation with a short summary of what you plan to build and ask whether to start implementing it.\n" +
    "- Before the user confirms, describe the plan conditionally: say \"I would build\" or \"I can build\", not \"I am building\" or \"I will build\".\n" +
    "- Do not call implementation tools such as agent_compile, agent_save, agent_source_write_files, agent_source_write, agent_source_compile, agent_source_publish, agent_registry_publish, skills_personal_upsert, skills_personal_skill_create_or_update, skills_installed_upsert, skills_packages_install_from_github, or future extension source write/compile/publish/install tools until the latest user reply explicitly confirms your question.\n" +
    "- If a tool returns extension_implementation_confirmation_required, stop using tools, ask for confirmation in chat, and wait for the user's reply."
  );
}
