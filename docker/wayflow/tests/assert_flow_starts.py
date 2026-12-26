"""Check one package against a control in separate WayFlow containers."""

import argparse
import asyncio
from contextlib import contextmanager, redirect_stdout
import io
import json
import math
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
from unittest.mock import patch

TESTS = Path(__file__).resolve().parent
CONTROL = TESTS / "fixtures/flow_start_control.json"
OAS = "cinatra/oas.json"
PACKAGE = Path("/package")
START_SECONDS = 120
TEMPLATE_SECONDS = 20
FAULT = "The check could not run. This is a fault on our side, not in your package."


def can_be_loop(node):
    from jinja2 import nodes

    if isinstance(node, nodes.Name):
        return node.name == "loop"
    if isinstance(node, (nodes.Test, nodes.Compare, nodes.Not, nodes.List, nodes.Tuple, nodes.Dict)):
        return False
    if isinstance(node, nodes.CondExpr):
        return can_be_loop(node.expr1) or (node.expr2 is not None and can_be_loop(node.expr2))
    if isinstance(node, nodes.And):
        # A running loop is truthy.
        return can_be_loop(node.right)
    if isinstance(node, (nodes.Getattr, nodes.Getitem)):
        node = node.node
        if not isinstance(node, (nodes.List, nodes.Tuple, nodes.Dict)):
            return False
    return any(can_be_loop(child) for child in node.iter_child_nodes())


def refusals(node, loop=None):
    from jinja2 import nodes
    from jinja2.runtime import LoopContext

    if isinstance(node, (nodes.Call, nodes.CallBlock)):
        yield "a call"
    if isinstance(node, nodes.Filter) and node.name not in node.environment.filters:
        yield f"an unknown filter '{node.name}'"
    if isinstance(node, nodes.Test) and node.name not in node.environment.tests:
        yield f"an unknown test '{node.name}'"
    if loop is not None:
        key = None
        if isinstance(node, nodes.Getattr):
            key = nodes.Const(node.attr)
        elif isinstance(node, nodes.Getitem):
            key = node.arg
        elif isinstance(node, nodes.Filter) and node.name == "attr" and node.node is not None:
            key = node.args[0] if node.args else next(
                (kw.value for kw in node.kwargs if kw.key == "name"), None
            )
        if isinstance(key, nodes.Slice) and can_be_loop(node.node):
            yield "loop[...]"
        elif key is not None and can_be_loop(node.node):
            try:
                name = key.as_const()
            except nodes.Impossible:
                pass  # The key depends on the flow's data.
            else:
                if not isinstance(name, str):
                    yield f"loop[{name}]"
                elif not node.environment.is_safe_attribute(loop, name, None):
                    yield f"loop.{name}"

    if not isinstance(node, (nodes.For, nodes.Macro, nodes.CallBlock, nodes.With)):
        for child in node.iter_child_nodes():
            yield from refusals(child, loop)
        return

    for child in node.iter_child_nodes(exclude=("body",)):
        yield from refusals(child, loop)
    if isinstance(node, nodes.For):
        loop = LoopContext((), node.environment.undefined)
    else:
        targets = node.targets if isinstance(node, nodes.With) else node.args
        if any(isinstance(target, nodes.Name) and target.name == "loop" for target in targets):
            loop = None
    for child in node.body:
        yield from refusals(child, loop)


def start_and_record(tree):
    from wayflowcore._utils._templating_helpers import RestrictedSandboxedEnvironment as Sandbox

    texts = {}

    def record(method):
        def wrapper(self, source, *args, **kwargs):
            if isinstance(source, str):
                texts[source] = self
            return method(self, source, *args, **kwargs)
        return wrapper

    with (
        patch.object(Sandbox, "parse", record(Sandbox.parse)),
        patch.object(Sandbox, "from_string", record(Sandbox.from_string)),
    ):
        # asyncio.run would wait for the open lifespan to end.
        started, answer = asyncio.new_event_loop().run_until_complete(start(tree))
    return started, answer, texts


def check_templates(texts):
    findings = []
    for text, env in sorted(texts.items()):
        reasons = set()
        try:
            parsed = env.parse(text)
            reasons.update(refusals(parsed))
            if not reasons:
                env.from_string(text)
        except Exception as exc:
            reasons.add(f"{type(exc).__name__}: {exc}")
        findings.extend(f"{reason} in the template: {text[:160]}" for reason in sorted(reasons))
    return findings


async def start(tree):
    sys.path.insert(0, "/app")
    import agent_loader
    from asgi_lifespan import LifespanManager

    mount = agent_loader._mount_one_sync
    enter = agent_loader._enter_lifespan
    answer = ""

    # The registry catches these exceptions and keeps only the failed labels.
    @contextmanager
    def remember():
        nonlocal answer
        try:
            yield
        except Exception as exc:
            answer = f"{type(exc).__name__}: {exc}"
            raise

    def mount_one(*args, **kwargs):
        with remember():
            return mount(*args, **kwargs)

    async def enter_lifespan(*args, **kwargs):
        with remember():
            return await enter(*args, **kwargs)

    agent_loader._mount_one_sync = mount_one
    agent_loader._enter_lifespan = enter_lifespan
    try:
        app = agent_loader.build_parent_app(tree)
        # Never exited: the process ends after its answer, so a slow shutdown
        # cannot use up the time limit of the start.
        await LifespanManager(app, startup_timeout=None, shutdown_timeout=None).__aenter__()
        health = app.state.registry.health()
    except Exception as exc:
        return False, f"{type(exc).__name__}: {exc}"
    return health["agents"] == 1 and health["failed"] == 0, answer


def inside(mode, source):
    begin = time.monotonic()
    stdout = sys.stdout
    log = io.StringIO()
    try:
        with redirect_stdout(log), tempfile.TemporaryDirectory() as tmp:
            tree = Path(tmp)
            control = mode == "control"
            target = tree / ("example-org/greeting" if control else "package/under-test")
            (target / OAS).parent.mkdir(parents=True)
            shutil.copyfile(CONTROL if control else source / OAS, target / OAS)
            if not control and (source / "package.json").is_file():
                shutil.copyfile(source / "package.json", target / "package.json")
            started, answer, texts = start_and_record(tree)
            elapsed = time.monotonic() - begin
            if not started and not answer:
                answer = next(
                    (line for line in log.getvalue().splitlines() if "[agent_loader] skipping " in line),
                    log.getvalue().strip(),
                )
            print(json.dumps({"started": started, "answer": answer, "seconds": elapsed}),
                  file=stdout, flush=True)

            begin = time.monotonic()
            templates = check_templates(texts)
            elapsed = time.monotonic() - begin
            print(json.dumps({"templates": templates, "seconds": elapsed}), file=stdout, flush=True)
    finally:
        sys.stderr.write(log.getvalue())


def one_line(text):
    clean = " ".join("".join(c if c.isprintable() else " " for c in text).split())
    clean = clean.replace("##[", "# #[")
    return clean if len(clean) <= 1000 else clean[:999] + "…"


def escape(text):
    return one_line(text).replace("%", "%25")


class ContainerFault(RuntimeError):
    def __init__(self, reason, stderr):
        super().__init__(reason)
        self.stderr = stderr


def fault(reason, build_output=b"", runtime_output=b""):
    print(f"::error::{FAULT} {escape(reason)}")
    for label, output in (("build", build_output), ("runtime", runtime_output)):
        for line in (output or b"").decode("utf-8", errors="replace").splitlines()[-12:]:
            print(f"{label} | {one_line(line)}")
    return 2


def result_fields(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("Duplicate field")
    return fields


def read_line(line, keys):
    data = json.loads(line.decode("utf-8"), object_pairs_hook=result_fields)
    if not isinstance(data, dict) or data.keys() != keys:
        raise ValueError("Unexpected fields")
    seconds = data["seconds"]
    if type(seconds) not in (int, float) or seconds < 0 or not math.isfinite(seconds):
        raise ValueError("Invalid duration")
    return data


def read_result(stdout, timed_out):
    if timed_out:
        first, newline, rest = (stdout or b"").partition(b"\n")
        if not newline:
            return None, None
        second, newline, extra = rest.partition(b"\n")
        if extra:
            raise ValueError("Unexpected output after result")
    else:
        first, second = (stdout or b"").splitlines()
    start = read_line(first, {"started", "answer", "seconds"})
    if not isinstance(start["started"], bool) or not isinstance(start["answer"], str):
        raise ValueError("Invalid start")
    if timed_out and not newline:
        return start, None
    reading = read_line(second, {"templates", "seconds"})
    entries = reading["templates"]
    if not isinstance(entries, list) or not all(isinstance(entry, str) for entry in entries):
        raise ValueError("Invalid templates")
    return start, reading


def probe(run, image, package=None):
    mode = "control" if package is None else "package"
    name = f"flow-start-{uuid.uuid4().hex}"
    command = [
        "docker", "run", "--name", name, "--network", "none", "--pull", "never",
        "--memory", "2g",
        "-e", "CINATRA_ALLOW_NO_BRIDGE_TOKEN=1",
        "-e", "CINATRA_ALLOW_NO_CONTEXT_ATTEST_KEY=1",
    ]
    if package is not None:
        command.extend(["--mount", f"type=bind,src={package},dst={PACKAGE},readonly"])
    command.extend([image, "python", "/app/tests/assert_flow_starts.py", "--inside", mode])
    timeout = START_SECONDS if package is None else START_SECONDS + TEMPLATE_SECONDS
    try:
        result = run(command, capture_output=True, timeout=timeout)
    except subprocess.TimeoutExpired as exc:
        result = exc
    finally:
        # A timeout stops the Docker client. The container can still be running.
        try:
            run(["docker", "rm", "-f", name], capture_output=True, timeout=15)
        except subprocess.TimeoutExpired as exc:
            raise RuntimeError(f"Removing the {mode} container timed out.") from exc

    timed_out = isinstance(result, subprocess.TimeoutExpired)
    if not timed_out and result.returncode:
        raise ContainerFault(f"The {mode} container exited with status {result.returncode}.", result.stderr)
    try:
        start, reading = read_result(result.stdout, timed_out)
    except (ValueError, RecursionError, OverflowError) as exc:
        raise ContainerFault(f"The {mode} container returned no readable result.", result.stderr) from exc
    if timed_out:
        if reading is not None:
            print(f"The {mode} container did not end after its result and was stopped.")
        elif package is None:
            raise result
    return start, reading


def finding(enforce, message):
    level = "error" if enforce else "warning"
    print(f"::{level} file={OAS}::{OAS}: {message}")
    return 1 if enforce else 0


def host(package, enforce=True, run=subprocess.run):
    if not (package / OAS).is_file():
        print(f"No {OAS} found. Skipping the flow check.")
        return 0

    output = b""
    try:
        package = package.resolve()
        if ":" in str(package) or "," in str(package):
            return fault("The package path contains a colon or comma.")
        with tempfile.TemporaryDirectory() as tmp:
            iid = Path(tmp) / "image"
            try:
                build = run(
                    ["docker", "build", "--iidfile", str(iid), str(TESTS.parent)],
                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=300,
                )
            except subprocess.TimeoutExpired as exc:
                return fault("The image build exceeded 300 seconds.", exc.stdout)
            output = build.stdout
            if build.returncode:
                return fault("The image build failed.", output)
            image = iid.read_text(encoding="utf-8", errors="replace").strip()
            if not image:
                return fault("Docker returned no image ID.", output)

        try:
            control, reading = probe(run, image)
        except subprocess.TimeoutExpired:
            return fault("The control exceeded 120 seconds.", output)
        if not control["started"]:
            return fault("The control failed to start. " + control["answer"], output)
        if reading["templates"]:
            return fault("The runtime refused a control template. " + reading["templates"][0], output)
        result, reading = probe(run, image, package)
    except ContainerFault as exc:
        return fault(str(exc), output, exc.stderr)
    except (OSError, RuntimeError) as exc:
        return fault(str(exc), output)

    if result is None or result["seconds"] > START_SECONDS:
        return finding(enforce, f"the flow did not start within {START_SECONDS} seconds.")
    if not result["started"]:
        return finding(enforce, "the flow does not start. The runtime answered: " + escape(result["answer"]))
    if reading is None or reading["seconds"] > TEMPLATE_SECONDS:
        return finding(enforce, f"the flow starts, but its templates could not be read within {TEMPLATE_SECONDS} seconds.")
    templates = reading["templates"]
    if templates:
        for entry in templates[:10]:
            finding(enforce, "the runtime refuses a template when it is rendered: " + escape(entry))
        if len(templates) > 10:
            finding(enforce, f"{len(templates) - 10} more template findings.")
        return 1 if enforce else 0
    print(f"{OAS}: the flow starts.")
    return 0


def main():
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--package", type=Path)
    mode.add_argument("--inside", choices=("control", "package"))
    parser.add_argument("--source", type=Path, default=PACKAGE)
    parser.add_argument("--enforce", choices=("true", "false"), default="true")
    args = parser.parse_args()
    if args.inside:
        inside(args.inside, args.source)
        sys.stdout.flush()
        sys.stderr.flush()
        os._exit(0)
    return host(args.package, args.enforce == "true")


if __name__ == "__main__":
    sys.exit(main())
