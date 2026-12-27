#!/usr/bin/env python3
"""Render the closed beta from the local Sprig tracker, or record a verified step.

    python3 tools/release-board.py init
    python3 tools/release-board.py
    python3 tools/release-board.py update 359 --check 1 --evidence 'Access tests passed'
    python3 tools/release-board.py update 359 --stage waiting --event 'Needs a QA login'
    python3 tools/release-board.py update 359 --stage done --answer 'Verified all checks'
    python3 tools/release-board.py reopen 359 --reason 'Requirements changed'

Record only sanitized observations. This tool never calls Shopify or enables access.
"""
import argparse
import fcntl
import os
import re
from contextlib import ExitStack
from datetime import datetime, timezone
from html import escape
from pathlib import Path
from tempfile import NamedTemporaryFile
from urllib.parse import quote

WORKSPACE = Path(__file__).resolve().parents[2]
BOARD = "PreStockIt-Launch-Board.html"
STAGES = {"active": "In progress", "waiting": "Waiting", "verify": "In review", "done": "Done"}
CHECK = re.compile(r"^- \[([ xX])\] (.+)$", re.M)
# Public starting points only. Never import a developer's tracker into a clone.
TEMPLATES = {
    356: ("Checkout", "Checkout protection", "Reject incorrect plans",
          "Check alternate purchase paths", "Revisit saved carts after a pause"),
    357: ("Catalog", "Protection ownership", "Review ownership evidence",
          "Preserve merchant settings", "Retest conflicting ownership"),
    358: ("Themes", "Theme and channels", "Inspect product placement",
          "Check each sales channel", "Verify restoration"),
    359: ("Access", "Staff and mobile", "Check restricted actions",
          "Test narrow screens and touch", "Verify real staff and device access"),
    360: ("Accounts", "Buyer cancellation", "Check account and order isolation",
          "Verify the signed-in block", "Reconcile a test reversal"),
    361: ("Reports", "Order history", "Find missing records",
          "Check totals and exports", "Reconcile remaining gaps"),
    362: ("Mail", "Delivery events", "Verify sender isolation",
          "Check event signatures and deduplication", "Confirm delivery and bounce handling"),
}


def initialize(root, output):
    if any(root.iterdir()) or output.exists():
        raise ValueError("Use an empty tracker directory and a new board path")
    (root / "issues").mkdir(mode=0o700)
    save(root / "map.md", "# Release map\n\n## Notes\n\n## Decisions so far\n\n## Fog\n")
    for number, (owner, title, *checks) in TEMPLATES.items():
        save(root / "issues" / f"{number}-prestockit-{owner.lower()}.md",
             f"# {title}\n\nStatus: claimed\nType: task\nOwner: {owner}\n"
             "Release: prestockit-beta\nStage: active\n\n## Acceptance\n\n"
             + "".join(f"- [ ] {check}\n" for check in checks)
             + "\n## Boundary\n\nUse isolated fixtures. Record live checks separately.\n\n## Comments\n")


def section(text, name):
    match = re.search(r"^## " + name + r"\n(.*?)(?=^## |\Z)", text, re.M | re.S)
    return match[1].strip() if match else ""


def field(text, key):
    matches = re.findall(r"^" + key + r":[ \t]*(.*)$", text.partition("\n## ")[0], re.M)
    if len(matches) > 1:
        raise ValueError(f"Duplicate {key} field")
    return matches[0].strip() if matches else ""


def issue(root, number):
    paths = list((root / "issues").glob(f"{number:02d}-*.md"))
    if len(paths) != 1 or paths[0].is_symlink():
        raise ValueError(f"Expected one local issue for #{number}")
    return paths[0]


class Ticket:
    def __init__(self, root, number, text=None):
        self.path = issue(root, number)
        self.text = text if text is not None else self.path.read_text(encoding="utf-8")
        self.number = number
        self.title = self.text.split("\n", 1)[0].removeprefix("# ")
        self.owner = field(self.text, "Owner")
        self.stage = field(self.text, "Stage")
        self.checks = CHECK.findall(section(self.text, "Acceptance"))
        self.count = sum(mark.lower() == "x" for mark, _ in self.checks)
        self.answer = section(self.text, "Answer")
        self.blocked = []
        dependencies = field(self.text, "Blocked by")
        if dependencies and not re.fullmatch(r"\d+(?:\s*,\s*\d+)*", dependencies):
            raise ValueError(f"Invalid dependencies for #{number}")
        self.dependencies = list(dict.fromkeys(int(dep) for dep in dependencies.split(",") if dep))
        for dep in self.dependencies:
            path = issue(root, dep)
            if field(path.read_text(encoding="utf-8"), "Status") != "resolved":
                self.blocked.append(path)
        status = "resolved" if self.stage == "done" else "claimed"
        if (field(self.text, "Release") != "prestockit-beta" or self.stage not in STAGES
                or field(self.text, "Status") != status or not self.checks or not self.owner
                or self.text.count("\n## Comments\n") != 1):
            raise ValueError(f"Invalid release ticket #{number}")
        if self.stage == "done" and (not self.answer or self.count != len(self.checks)):
            raise ValueError(f"Unfinished release ticket #{number} cannot be resolved")
        if self.stage != "done" and self.answer:
            raise ValueError(f"Unresolved ticket #{number} has an active answer")

    def reopen(self, reason, date, tickets):
        if self.stage != "done":
            raise ValueError("Only a resolved ticket can be reopened")
        for ticket in tickets.values():
            if self.number in ticket.dependencies and ticket.stage == "done":
                raise ValueError(f"Reopen dependent ticket #{ticket.number} first")
        before, answer, _ = self.text.partition("\n## Answer\n")
        if not answer:
            raise ValueError("Missing prior answer")
        previous = " ".join(self.answer.splitlines())
        checks = section(before, "Acceptance")
        start = before.index(checks, before.index("## Acceptance"))
        fresh = CHECK.sub(r"- [ ] \2", checks)
        text = before[:start] + fresh + before[start + len(checks):]
        text = re.sub(r"^Status:.*$", "Status: claimed", text, count=1, flags=re.M)
        text = re.sub(r"^Stage:.*$", "Stage: active", text, count=1, flags=re.M)
        text = (text.rstrip() + f"\n- {date} · Previous answer · {previous}"
                f"\n- {date} · Reopened and reset checks · {reason}\n")
        return Ticket(self.path.parents[1], self.number, text)

    def update(self, opts, date):
        if self.stage == "done":
            raise ValueError("Already resolved")
        if self.blocked and (opts.check or opts.stage not in (None, "waiting")):
            raise ValueError("Resolve listed dependencies before proceeding")
        if (opts.stage == "done") != bool(opts.answer):
            raise ValueError("Resolving requires both --stage done and --answer")
        if bool(opts.check) != bool(opts.evidence):
            raise ValueError("Supply --check N and --evidence together")
        if not any([opts.check, opts.event, opts.stage]):
            raise ValueError("Nothing to update")
        acceptance = section(self.text, "Acceptance")
        rows = list(CHECK.finditer(acceptance))
        events = []
        for index in sorted(set(opts.check)):
            if index < 1 or index > len(rows) or rows[index - 1][1] != " ":
                raise ValueError(f"Check {index} is missing or already verified")
            at = rows[index - 1].start(1)
            acceptance = acceptance[:at] + "x" + acceptance[at + 1:]
            events.append(f"Check {index} · {opts.evidence}")
        start = self.text.index(section(self.text, "Acceptance"), self.text.index("## Acceptance"))
        text = self.text[:start] + acceptance + self.text[start + len(acceptance):]
        if opts.stage:
            text = re.sub(r"^Stage:.*$", "Stage: " + opts.stage, text, count=1, flags=re.M)
            if opts.stage != self.stage:
                events.insert(0, f"Stage changed to {STAGES[opts.stage].lower()}.")
        if opts.event:
            events.append(opts.event)
        text = text.rstrip() + "".join(f"\n- {date} · {event}" for event in events) + "\n"
        if opts.answer:
            text = re.sub(r"^Status:.*$", "Status: resolved", text, count=1, flags=re.M)
            text += f"\n## Answer\n\n{opts.answer}\n"
        return Ticket(self.path.parents[1], self.number, text)


def read_tickets(root):
    if (root / "issues").is_symlink():
        raise ValueError("Use a local issues directory")
    tickets = {n: Ticket(root, n) for n in TEMPLATES}
    visited = set()

    def visit(number, ancestors):
        if number in visited:
            return
        if number in ancestors:
            raise ValueError(f"Circular dependency at #{number}")
        ticket = tickets[number]
        for dep in tickets[number].dependencies:
            if dep in tickets:
                visit(dep, ancestors | {number})
                # An external prerequisite may have reopened since resolution.
                # Keep the board readable so each affected ticket can reopen.
                if tickets[dep].blocked and tickets[dep].path not in ticket.blocked:
                    ticket.blocked.append(tickets[dep].path)
        visited.add(number)

    for ticket in tickets.values():
        visit(ticket.number, set())
    return tickets


def decision(root, ticket):
    path = root / "map.md"
    if path.is_symlink():
        raise ValueError("Use a local tracker map")
    text = path.read_text(encoding="utf-8")
    marker = "## Decisions so far\n"
    if text.count(marker) != 1:
        raise ValueError("Expected one decisions section")
    before, after = text.split(marker)
    body, heading, rest = after.partition("\n## ")
    prefix = f"- [{ticket.number}](issues/{ticket.path.name})"
    rows = body.rstrip().splitlines()
    matches = [row for row in rows if row.startswith(prefix)]
    if ticket.stage == "done":
        if matches:
            raise ValueError("Ticket already recorded")
        rows.append(f"{prefix} {ticket.answer}")
    else:
        if len(matches) != 1:
            raise ValueError("Expected one decision to retire")
        rows.remove(matches[0])
    return path, before + marker + "".join(row + "\n" for row in rows) + heading + rest


def link(path, label, output):
    href = quote(os.path.relpath(path, output.parent))
    return f'<a href="{href}">{escape(label)}</a>'


def card(ticket, output):
    def item(index, mark, value):
        checked = mark.lower() == "x"
        flag = '<b aria-label="Verified">✓</b>' if checked else f"<i>{index}</i>"
        return f"<li>{flag}<span>{escape(value)}</span></li>"

    rows = "".join(item(i, *row) for i, row in enumerate(ticket.checks, 1))
    blockers = ", ".join(link(p, "#" + p.stem.split("-")[0], output) for p in ticket.blocked)
    gate = f'<p class="gate">Waiting for {blockers}</p>' if blockers else ""
    if blockers and ticket.stage == "done":
        gate += "<p>Previous checks excluded. Reopen this ticket to verify again.</p>"
    comments = section(ticket.text, "Comments").splitlines()
    latest = ticket.answer or (comments[-1].removeprefix("- ") if comments else "")
    history = "".join(f'<p>{escape(line.removeprefix("- "))}</p>' for line in comments)
    stage = "waiting" if ticket.blocked else ticket.stage
    return f"""<article data-stage="{stage}" id="t{ticket.number}">
    <header><span>#{ticket.number} &nbsp; / &nbsp; {escape(ticket.owner)}</span>
    <strong class="{stage}">{STAGES[stage]}</strong></header>
    <h2>{escape(ticket.title)}</h2>{gate}<ul>{rows}</ul>
    <footer><p>{escape(latest)}</p><details><summary>Evidence and scope</summary>
    <h3>Test boundary</h3><p>{escape(section(ticket.text, 'Boundary'))}</p>
    <h3>Activity</h3>{history}</details>
    {link(ticket.path, "Open ticket ↗", output)}</footer></article>"""


def render(tickets, output, now):
    passed = sum(t.count for t in tickets if not (t.blocked and t.stage == "done"))
    checks = sum(len(t.checks) for t in tickets)
    done = sum(t.stage == "done" and not t.blocked for t in tickets)
    filters = "".join(f'<button data-filter="{stage}" aria-pressed="false">{label}</button>'
                      for stage, label in STAGES.items())
    return f"""<!doctype html><html lang="en"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
    <title>PreStockIt · Beta verification</title><style>{CSS}</style>
    <main><header><b>PreStockIt &nbsp; / &nbsp; Closed beta</b>
    <span>Snapshot · {now:%d %b %Y · %H:%M} UTC</span></header>
    <section><h1>Release checks</h1><div>
    <b>{passed} of {checks} checks verified</b> &nbsp; · &nbsp; {done} of {len(tickets)} tickets resolved
    <progress value="{passed}" max="{checks}" aria-label="Checks verified"></progress></div></section>
    <nav aria-label="Filter tickets"><button data-filter="" aria-pressed="true">All tickets</button>{filters}
    <input type="search" placeholder="Search tickets" aria-label="Search tickets"></nav>
    <div class="grid">{''.join(card(ticket, output) for ticket in tickets)}</div>
    <p hidden role="status">No matching tickets. Clear the search or try another stage.</p>
    </main><script>{JS}</script></html>"""


CSS = """
*{box-sizing:border-box}body{margin:0;background:#f6f7f2;color:#18342c;font:15px/1.5 system-ui,sans-serif}
main{max-width:1190px;margin:auto;padding:3vw}header,section,nav{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
header,section{justify-content:space-between}header{font-size:13px;color:#536760}
main>header{border-bottom:1px solid #d3ded5;padding-bottom:15px}header b{font-size:16px;color:#14513d}
section{margin:34px 0}h1{font-size:clamp(36px,5vw,64px);letter-spacing:-.055em;line-height:1.1;margin:0}
progress{display:block;width:100%;height:12px;accent-color:#137451;margin-top:8px}
nav{gap:6px;margin:22px 0}button,input{font:inherit;border:1px solid #cbd7ce;color:inherit;background:white;border-radius:24px;padding:7px 14px}
input{margin-left:auto;max-width:100%}button,summary{cursor:pointer}button[aria-pressed=true]{background:#163d31;color:white}
.grid{display:grid;gap:16px;grid-template-columns:repeat(auto-fill,minmax(min(335px,100%),1fr))}
article:not([hidden]){display:flex;flex-direction:column}footer{margin-top:auto}
article{background:white;padding:22px;border:1px solid #dce3db;border-radius:16px;overflow-wrap:anywhere}
strong{font-size:12px;padding:3px 10px;border-radius:20px}
.active{background:#e6effe;color:#254b7e}.waiting,.gate{background:#fff1cb;color:#764812}
.verify{background:#efeaff;color:#594589}.done,li b{background:#d5f6e5;color:#09573a}
h2{font-size:22px;line-height:1.15;letter-spacing:-.03em;margin:16px 0}h3{font-size:14px}
ul{padding:0;margin:0 0 16px}li{display:flex;align-items:start;gap:10px;margin-bottom:13px}
li b,i{min-width:22px;line-height:22px;border-radius:50%;text-align:center;font-size:12px}
i{font-style:normal;background:#edf1ec}footer{border-top:1px solid #e2e9e3;font-size:14px;color:#485c55}
details{margin:12px 0}a,summary{color:#10674c;font-weight:600}a{text-underline-offset:3px}
@media(max-width:770px){input{width:100%;margin-top:6px}main{padding:16px}nav button{font-size:14px;padding:6px 10px}}
@media(max-width:480px){nav button{flex:1 0 29%;padding:7px 4px}nav button:nth-child(-n+2){flex-basis:45%}}
"""
JS = """
const cards = Array.from(document.querySelectorAll('article'));
const search = document.querySelector('input');
const buttons = document.querySelectorAll('button');
let stage = '';
function filter() {
  const query = search.value.toLowerCase().trim();
  for (const card of cards) card.hidden = (stage && card.dataset.stage !== stage) ||
    !card.textContent.toLowerCase().includes(query);
  document.querySelector('[role=status]').hidden = cards.some(card => !card.hidden);
}
for (const button of buttons) button.onclick = () => {
  stage = button.dataset.filter;
  for (const item of buttons) item.setAttribute('aria-pressed', item === button);
  filter();
};
search.oninput = filter;
"""


def save(path, text):
    with NamedTemporaryFile("w", dir=path.parent, encoding="utf-8", delete=False) as temp:
        temp.write(text)
    try:
        os.replace(temp.name, path)
    finally:
        Path(temp.name).unlink(missing_ok=True)


def line(value):
    if not value.strip() or len(value.splitlines()) != 1:
        raise argparse.ArgumentTypeError("Use one nonempty line")
    return value.strip()


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--root", type=Path, help="Private tracker folder (default ../.scratch/sprig)")
    parser.add_argument("--output", type=Path, help="Local HTML snapshot path")
    commands = parser.add_subparsers(dest="command")
    commands.add_parser("init", help="Create a clean seven-ticket tracker")
    reopen = commands.add_parser("reopen", help="Reset a resolved ticket and retire its map entry")
    reopen.add_argument("number", type=int)
    reopen.add_argument("--reason", type=line, required=True)
    update = commands.add_parser("update", help="Record an event or verification result")
    update.add_argument("number", type=int)
    update.add_argument("--stage", choices=STAGES)
    update.add_argument("--check", type=int, action="append", default=[])
    for key in ("event", "evidence", "answer"):
        update.add_argument("--" + key, type=line)
    args = parser.parse_args()
    try:
        root = (args.root or WORKSPACE / ".scratch/sprig").resolve()
        output = args.output or (root if args.root else WORKSPACE) / BOARD
        output = output.parent.resolve() / output.name
        if output.suffix != ".html" or output.is_symlink() or output.is_dir():
            raise ValueError("Choose a local .html output file")
        if args.command == "init":
            root.mkdir(parents=True, mode=0o700, exist_ok=True)
        if not output.parent.is_dir():
            raise ValueError("Missing output directory")
        # Serialize updates without creating a lockfile in the tracker.
        directory = os.open(root, os.O_RDONLY)
        try:
            fcntl.flock(directory, fcntl.LOCK_EX)
            now = datetime.now(timezone.utc)
            if args.command == "init":
                initialize(root, output)
            reopening = args.command == "reopen"
            tickets = read_tickets(root)
            with ExitStack() as rollback:
                if args.command in ("update", "reopen"):
                    if args.number not in tickets:
                        raise ValueError("Choose a ticket from 356 through 362")
                    current = tickets[args.number]
                    if reopening:
                        changed = current.reopen(args.reason, now.date(), tickets)
                    else:
                        changed = current.update(args, now.date())
                    pointer = decision(root, changed) if reopening or changed.stage == "done" else None
                    save(current.path, changed.text)
                    rollback.callback(save, current.path, current.text)
                    if pointer:
                        previous = pointer[0].read_text(encoding="utf-8")
                        save(*pointer)
                        rollback.callback(save, pointer[0], previous)
                    tickets = read_tickets(root)
                save(output, render(tickets.values(), output, now))
                rollback.pop_all()
            print(output)
        finally:
            os.close(directory)
    except (OSError, ValueError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
