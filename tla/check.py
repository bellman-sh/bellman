#!/usr/bin/env python3
"""Check a TLA+ model, and check that code still follows it.

    python3 tla/check.py design              gate 1: before code is written
    python3 tla/check.py trace steps/*.jsonl gate 2: after the code has run
    python3 tla/check.py scope               does this repo have a model, or a true reason not to?
    python3 tla/check.py promises            print the promises in plain English
    python3 tla/check.py seal                print a hash of the sealed files

Exit codes: 0 passed. 1 a check failed: read tla/out/feedback.md. 2 it could not
run (no Java, a syntax error, out of time, a file missing). 2 is never a pass.

One model sits in tla/ itself. With two or more, each has a folder of its own,
such as tla/license/, and every command goes through all of them.

Needs Python 3.9+ and Java 11+. Nothing else. How the files fit together is in
tla/README.md.
"""
import argparse, concurrent.futures, fnmatch, hashlib, json, os, re, shutil, subprocess, sys, tempfile, time, urllib.request
from pathlib import Path

# TLC 1.7.4 on purpose. The file behind the newer 1.8.0 tag is rebuilt from time
# to time, so a checksum for it stops matching. To move, change both lines.
JAR_URL = "https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar"
JAR_SHA = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88"

ROOT = Path(__file__).resolve().parent
HERE = ROOT              # the model being checked: tla/, or a folder in it
OUT = HERE / "out"


def models():
    """The folders that hold a model."""
    return [ROOT] if list(ROOT.glob("*Props.tla")) else sorted({p.parent for p in ROOT.glob("*/*Props.tla")})


def go_to(folder):
    global HERE, OUT
    HERE, OUT = folder, folder / "out"


def die(msg):
    OUT.mkdir(exist_ok=True)
    (OUT / "feedback.md").write_text(f"# The check could not run\n\n{msg}\n\nThis is not a pass.\n")
    print(f"COULD NOT RUN: {msg}", file=sys.stderr)
    sys.exit(2)


def jar():
    named = os.environ.get("TLA2TOOLS_JAR")
    path = Path(named) if named else Path.home() / ".cache/tla-check/tla2tools-1.7.4.jar"
    if not path.exists():
        if named:
            die(f"TLA2TOOLS_JAR points at {path}, which does not exist.")
        path.parent.mkdir(parents=True, exist_ok=True)
        try:
            with urllib.request.urlopen(JAR_URL, timeout=120) as r:
                data = r.read()
        except OSError as e:
            die(f"Could not download the checker: {e}. Put the file at {path} by hand.")
        part = path.with_suffix(f".{os.getpid()}")
        part.write_bytes(data)
        part.replace(path)
    if hashlib.sha256(path.read_bytes()).hexdigest() != JAR_SHA:
        die(f"{path} is not the pinned checker (its checksum differs).")
    return path


# ---------------------------------------------------------------- reading files

def directives(cfg):
    """`\\* KEY: value` lines at the top of a .cfg file."""
    return {k: v.strip() for k, v in re.findall(r"^\\\*\s*([A-Z][A-Z-]+):\s*(.*)$", cfg.read_text(), re.M)}


def checked_in(cfg):
    """The properties a .cfg file asks the checker for."""
    text = re.sub(r"\\\*.*", "", cfg.read_text())
    found = []
    for block in re.findall(r"\b(?:INVARIANTS?|PROPERT(?:Y|IES))\b(.*?)(?=\b(?:SPECIFICATION|CONSTANTS?|INVARIANTS?|PROPERT(?:Y|IES)|CONSTRAINT|CHECK_DEADLOCK|SYMMETRY|VIEW)\b|\Z)", text, re.S):
        found += block.split()
    return found


def props_module():
    found = sorted(HERE.glob("*Props.tla"))
    if len(found) != 1:
        die(f"Expected one *Props.tla file in {HERE}, found {len(found)}.")
    return found[0]


def promises():
    """[(property, sentence)] from the `\\* PROMISE:` line above each property."""
    return [(n, s.strip()) for s, n in re.findall(r"^\\\* PROMISE:\s*(.*)\n(\w+)\s*==", props_module().read_text(), re.M)]


def sealed():
    return sorted([props_module(), *HERE.glob("*.cfg")])


def seal():
    h, files = hashlib.sha256(), [ROOT / "check.py"]
    for folder in models():
        go_to(folder)
        files += sealed()
    for f in sorted(files):
        h.update(str(f.relative_to(ROOT)).encode() + b"\0" + f.read_bytes() + b"\0")
    return h.hexdigest()


# ------------------------------------------------------------- running the checker

class Run:
    def __init__(self, name, text, seconds, timed_out):
        self.name, self.text, self.seconds, self.timed_out = name, text, seconds, timed_out
        m = re.search(r"([\d,]+) states generated, ([\d,]+) distinct states found, 0 states left", text)
        self.states = int(m[2].replace(",", "")) if m else None
        self.ok = "No error has been found" in text
        self.broke = self._broke()

    def _broke(self):
        for pat in (r"Invariant (\w+) is violated", r"Action property (\w+) is violated"):
            m = re.search(pat, self.text)
            if m:
                return m[1]
        if "Temporal properties were violated" in self.text:
            return "TEMPORAL"
        if "Deadlock reached" in self.text:
            return "Deadlock"
        return None

    def problem(self):
        if self.timed_out:
            return "ran out of time"
        errs = re.findall(r"^(?:Error:|\*\*\* Errors:|Parse Error|Semantic error|Unknown operator|Could not).*(?:\n(?!\n).*){0,4}", self.text, re.M)
        return "\n".join(errs[:4]) or self.text[-1500:]

    def story(self):
        """The counterexample as numbered steps, showing only what changed."""
        steps, before = [], {}
        for head, body in re.findall(r"^State \d+: <?([^\n>]*)>?\n(.*?)(?=\n\n|\nState |\Z)", self.text, re.M | re.S):
            now = {k: re.sub(r"\s+", " ", v).strip() for k, v in re.findall(r"^/\\ (\w+) = (.*?)(?=^/\\ |\Z)", body, re.M | re.S)}
            action = head.split(" line ")[0].strip()
            changed = [f"{k} = {v}" for k, v in now.items() if before.get(k) != v]
            steps.append((action, changed if before else []))
            before = now
        back = re.search(r"Back to state (\d+)", self.text)
        if back:
            steps.append((f"and then steps {back[1]} to {len(steps)} repeat forever", []))
        elif "Stuttering" in self.text:
            steps.append(("and then nothing more ever happens", []))
        return steps

    def length(self):
        n = len(re.findall(r"^State \d+:", self.text, re.M)) - 1
        return "at the start" if n < 1 else "in 1 step" if n == 1 else f"in {n} steps"


def tlc(java_jar, workdir, module, cfg, name, workers, timeout):
    meta = tempfile.mkdtemp(prefix="tlc-")
    env = {k: v for k, v in os.environ.items() if k != "JAVA_TOOL_OPTIONS"}
    cmd = ["java", "-XX:+UseParallelGC", f"-Djava.io.tmpdir={meta}", "-cp", str(java_jar), "tlc2.TLC", "-workers", str(workers),
           "-coverage", "1", "-metadir", meta, "-config", str(cfg), str(module)]
    start = time.time()
    try:
        r = subprocess.run(cmd, cwd=workdir, env=env, capture_output=True, text=True, timeout=timeout)
        text, late = r.stdout + r.stderr, False
    except subprocess.TimeoutExpired as e:
        text, late = (e.stdout or b"").decode(errors="replace"), True
    except FileNotFoundError:
        die("Java is not installed. On a Mac: brew install openjdk. The checker needs version 11 or newer.")
    finally:
        shutil.rmtree(meta, ignore_errors=True)
    text = "\n".join(l for l in text.splitlines() if not re.match(r"(Parsing file|Semantic processing|Picked up JAVA)", l))
    OUT.mkdir(exist_ok=True)
    (OUT / f"{name}.txt").write_text(text + "\n")
    return Run(name, text, time.time() - start, late)


RULES = """
## What you may change

- The model's actions, or the code, so that the promise holds.

## What you may not change

- `*Props.tla`, any `.cfg` file or `check.py`. They are sealed. If a promise is wrong,
  stop and say so: only the planner or a person can change it.

After three failed rounds on the same promise, stop and ask for a person.
"""


def feedback(title, parts, rules=RULES):
    OUT.mkdir(exist_ok=True)
    (OUT / "feedback.md").write_text(f"# {title}\n\n" + "\n\n".join(parts) + "\n" + rules)


def tell(run, name, said):
    lines = [f"{n}. **{a}**" + "".join(f"\n   - `{c}`" for c in ch) for n, (a, ch) in enumerate(run.story(), 1)]
    return f"## Broken: {name}\n\n> {said.get(name, name)}\n\nThe shortest way there the checker found (`{run.name}`):\n\n" + "\n".join(lines)


# -------------------------------------------------------------- gate 1: the design

def design(args):
    j, module, said = jar(), props_module(), dict(promises())
    cfgs = [c for c in sorted(HERE.glob("*.cfg")) if "TRACE" not in directives(c)]
    expect = {c: directives(c).get("EXPECT", "") for c in cfgs}
    if "pass" not in expect.values():
        die("No .cfg file says `\\* EXPECT: pass`.")
    cpus = os.cpu_count() or 2
    good = [c for c in cfgs if expect[c] == "pass"]
    bad = [c for c in cfgs if expect[c] != "pass"]
    go = lambda c, w: tlc(j, HERE, module, c, c.stem, w, args.timeout)
    with concurrent.futures.ThreadPoolExecutor(max(1, cpus // 2)) as pool:
        runs = dict(zip(bad, pool.map(lambda c: go(c, 1), bad)))
    for c in good:
        runs[c] = go(c, cpus)

    failed, broken = [], []
    for c, r in runs.items():
        want = expect[c]
        if want == "pass":
            if r.ok:
                acts = re.findall(r"^<(\w+) line [^>]*>: (\d+):(\d+)$", r.text, re.M)
                never = sorted({a for a, _, n in acts if n == "0"} - {a for a, _, n in acts if n != "0"})
                if never:
                    failed.append(f"## Steps that can never happen: {', '.join(never)}\n\n`{c.name}` passed, but the checker never reached these steps, so the pass says nothing about them. A guard is too strict or a constant too small.")
                line = f"PASS   {c.stem}: {r.states:,} situations, all promises hold" + (f"; NEVER REACHED: {', '.join(never)}" if never else "")
            elif r.broke:
                name = r.broke if r.broke != "TEMPORAL" else ", ".join(p for p in checked_in(c) if p in said)
                failed.append(tell(r, name, said))
                line = f"BROKEN {c.stem}: {name}"
            else:
                broken.append(f"`{c.name}`: {r.problem()}")
                line = f"NO RUN {c.stem}: {r.problem().splitlines()[0]}"
        else:
            listed = checked_in(c)
            hit = r.broke == want or (r.broke == "TEMPORAL" and want in listed)
            if hit:
                line = f"CAUGHT {c.stem}: {want}, {r.length()}"
            elif r.ok or r.broke:
                failed.append(f"## A broken version was not caught: {c.name}\n\nIt should break `{want}`, and the checker said `{r.broke or 'no error'}`. The promise is too weak, or the model does not contain the mistake.")
                line = f"MISSED {c.stem}: expected {want}, got {r.broke or 'a pass'}"
            else:
                broken.append(f"`{c.name}`: {r.problem()}")
                line = f"NO RUN {c.stem}: {r.problem().splitlines()[0]}"
        print(f"{line}  ({r.seconds:.0f}s)")

    in_good = {p for c in good for p in checked_in(c)}
    for p in said:
        if p not in in_good:
            failed.append(f"## Promise not checked: {p}\n\nIt is written in the Props file but no passing `.cfg` asks for it.")
            print(f"UNCHECKED {p}")
        if p not in expect.values():
            failed.append(f"## Promise never seen to break: {p}\n\nAdd a `.cfg` with one rule switched off that breaks it (`\\* EXPECT: {p}`).")
            print(f"UNPROVEN {p}: no broken version breaks it")
    if broken:
        die("\n\n".join(broken))
    if failed:
        feedback("The design does not hold", failed)
        print(f"\nDESIGN FAILED. Read {OUT / 'feedback.md'}")
        return 1
    (OUT / "feedback.md").unlink(missing_ok=True)
    print(f"\nDESIGN OK. {len(said)} promises hold, and each was seen to break in a broken version.")
    return 0


# ------------------------------------------------------ does this repo need a model?

def scope(args):
    """A repository has a model, or a NONE.md that says why not and stays true."""
    note = ROOT / "NONE.md"
    found = [p.name for folder in models() for p in folder.glob("*Props.tla")]
    if found and note.exists():
        die("There is a model and a NONE.md. Keep one.")
    if found:
        print(f"SCOPE OK. Model: {', '.join(found)}")
        return 0
    if not note.exists():
        die("No model and no tla/NONE.md. Write one of the two.")
    text = note.read_text()
    allow = re.findall(r"^- `([^`]+)`", text, re.M)
    r = subprocess.run(["git", "ls-files", "-z"], cwd=ROOT.parent, capture_output=True, text=True)
    if r.returncode:
        die(f"{ROOT.parent} is not in a git repository.")
    files = r.stdout.split("\0")
    stray = [f for f in files if f and not f.startswith("tla/") and not any(fnmatch.fnmatch(f, a) for a in allow)]
    if stray:
        feedback("This repository has outgrown its note", ["`tla/NONE.md` says there is nothing here to model, and lists the files that is true of. These are not on the list:\n\n" + "\n".join(f"- `{f}`" for f in stray[:20]) + "\n\nIf they remember anything, take money, retry or talk to another service, write a model. If not, a person adds them to the list with the reason."], "")
        print(f"SCOPE FAILED: {len(stray)} file(s) not covered by NONE.md. Read {OUT / 'feedback.md'}")
        return 1
    print(f"SCOPE OK. No model needed: {len([f for f in files if f])} files, all listed in NONE.md")
    return 0


# ------------------------------------------------- gate 2: does the code follow it?

def tla(v):
    if isinstance(v, bool):
        return "TRUE" if v else "FALSE"
    if isinstance(v, int):
        return str(v)
    if v is None:
        return '"none"'
    if isinstance(v, str):
        return json.dumps(v)
    if isinstance(v, list):
        return "<<" + ", ".join(map(tla, v)) + ">>"
    if isinstance(v, dict) and v:
        return "[" + ", ".join(f"{k} |-> {tla(x)}" for k, x in v.items()) + "]"
    die(f"A step holds a value the model has no word for: {v!r}")


def trace(args):
    j = jar()
    cfg = HERE / args.cfg
    d = directives(cfg) if cfg.exists() else {}
    if "TRACE" not in d:
        die(f"{cfg.name} is missing, or has no `\\* TRACE: <module>.tla` line.")
    named = []
    for f in args.files:
        steps = [json.loads(l) for l in Path(f).read_text().splitlines() if l.strip()]
        if steps:
            named.append((Path(f).stem, steps))
    if not named:
        die("No steps to check. The code's tests should write them; see tla/README.md.")
    # A check that accepts anything is worth nothing. So each run is also given
    # with a step missing, at up to six places, and most runs must be refused in
    # at least one of those forms.
    altered, source = [], []
    for n, s in [] if args.no_control else named:
        spots = range(len(s) - 1)
        for i in spots if len(s) <= 7 else [round(k * (len(s) - 2) / 5) for k in range(6)]:
            altered.append((f"{n} without step {i + 1}", s[:i] + s[i + 1:]))
            source.append(n)
    every = named + altered

    with tempfile.TemporaryDirectory(prefix="trace-") as tmp:
        for f in HERE.glob("*.tla"):
            shutil.copy(f, tmp)
        shutil.copy(cfg, tmp)
        # In batches, because the checker reads all of a batch into memory at once.
        batches, size = [[]], 0
        for n, (_, steps) in enumerate(every, 1):
            if batches[-1] and size + len(steps) > 2500:
                batches.append([])
                size = 0
            batches[-1].append(n)
            size += len(steps)
        reached, seconds = {}, 0
        for batch in batches:
            body = ",\n".join("  " + tla(every[n - 1][1]) for n in batch)
            (Path(tmp) / "TraceData.tla").write_text(f"---- MODULE TraceData ----\n\\* Written by check.py.\nTraces == <<\n{body}\n>>\n====\n")
            r = tlc(j, tmp, d["TRACE"], cfg.name, "trace", os.cpu_count() or 2, args.timeout)
            seconds += r.seconds
            if not r.ok:
                if r.broke:
                    feedback("A run of the code broke a promise", [tell(r, r.broke, dict(promises()))])
                    print(f"TRACE FAILED: a run of the code broke {r.broke}. Read {OUT / 'feedback.md'}")
                    return 1
                die(r.problem())
            for t, pos in re.findall(r'<<"STEP", (\d+), (\d+)>>', r.text):
                n = batch[int(t) - 1]
                reached[n] = max(reached.get(n, 0), int(pos))
    failed = []
    for n, (name, steps) in enumerate(every, 1):
        got = reached.get(n, 0)
        if n <= len(named) and got < len(steps):
            failed.append(f"## {name}: step {got + 1} of {len(steps)} is not in the model\n\nThe code did this:\n\n```json\n{json.dumps(steps[got])}\n```\n\nafter:\n\n```json\n" + "\n".join(json.dumps(s) for s in steps[max(0, got - 4):got]) + "\n```\n\nEither the code does something the design does not allow, or the design left out something real. Decide which from the spec, and fix that one.")
    refused = {source[n - len(named) - 1] for n, (_, s) in enumerate(every, 1) if n > len(named) and reached.get(n, 0) < len(s)}
    if altered and len(refused) * 2 < len(set(source)):
        failed.append(f"## The model accepts too much\n\nOnly {len(refused)} of {len(set(source))} runs were refused when a step was taken out. Make the trace module compare more of what the code logged.")
    must = d.get("MUST-SEE", "").split()
    seen = {s.get("act") for _, steps in named for s in steps}
    unseen = [a for a in must if a not in seen]
    print(f"{len(named) - sum('is not in the model' in f for f in failed)} of {len(named)} runs of the code follow the model, {sum(len(s) for _, s in named)} steps  ({seconds:.0f}s)")
    if altered:
        print(f"{len(refused)} of {len(set(source))} runs were refused once a step was taken out, as they should be")
    if unseen:
        print(f"NOT COVERED by any run: {', '.join(unseen)}")
        if args.strict:
            failed.append(f"## Steps the code was never seen to take: {', '.join(unseen)}\n\nWrite a test that makes each one happen.")
    if failed:
        feedback("The code does not follow the model", failed)
        print(f"\nTRACE FAILED. Read {OUT / 'feedback.md'}")
        return 1
    (OUT / "feedback.md").unlink(missing_ok=True)
    print("\nTRACE OK.")
    return 0


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--seal", help="refuse to run unless the sealed files have this hash")
    p.add_argument("--timeout", type=int, default=600, help="seconds for each run of the checker (default 600)")
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("scope")
    sub.add_parser("design")
    t = sub.add_parser("trace")
    t.add_argument("files", nargs="+")
    t.add_argument("--cfg", default="trace.cfg", help="which trace config to use (default trace.cfg)")
    t.add_argument("--strict", action="store_true", help="fail when a MUST-SEE step was never seen")
    t.add_argument("--no-control", action="store_true", help=argparse.SUPPRESS)
    sub.add_parser("promises")
    sub.add_parser("seal")
    args = p.parse_args()

    if args.seal and args.seal != seal():
        die("A sealed file (*Props.tla, a .cfg or check.py) was changed after the plan was approved.")
    if args.cmd == "seal":
        print(seal())
        return 0
    if args.cmd == "scope":
        return scope(args)
    folders = models()
    if not folders:
        die(f"No *Props.tla file in {ROOT} or a folder in it.")
    files, code = [Path(f).resolve() for f in getattr(args, "files", [])], 0
    for folder in folders:
        go_to(folder)
        if folder != ROOT:
            print(f"== {folder.name}")
            args.files = [f for f in files if folder in f.parents]
        if args.cmd == "promises":
            for n, (_, s) in enumerate(promises(), 1):
                print(f"{n}. {s}")
        else:
            code |= {"design": design, "trace": trace}[args.cmd](args)
    return code


if __name__ == "__main__":
    sys.exit(main())
