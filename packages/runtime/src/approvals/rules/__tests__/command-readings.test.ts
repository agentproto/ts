/**
 * The other readings of a command line (`commandReadings`) and what the resolution does with them: a written `deny` or `ask` also plays on the
 * command a part really runs, an `allow` never recognises more than the text as written, a reading that is not certain asks a person and
 * never refuses, and everyday commands that only mention a name keep the answer they had.
 */
import { describe, expect, it } from "vitest"

import { explainPolicy } from "../explain.js"
import { parseRulesBlock } from "../parse.js"
import { resolvePolicy } from "../resolve.js"
import { commandReadings, READING_LIMITS } from "../readings.js"
import { splitCompound } from "../shell.js"
import type { PolicyCall, RulesInput } from "../types.js"

const SH = "agentproto/shell"
const drafter = { operator: "operator:drafter" }
const sealed = (rules: Record<string, unknown>, star: "allow" | "ask" = "ask"): RulesInput => ({ sealed: parseRulesBlock({ defaults: { "*": star, rules } }), unsealed: { state: "absent" } })
const shell = (matchString: string): PolicyCall => ({ target: SH, shell: true, matchString })
const run = (rules: RulesInput, command: string) => resolvePolicy({ agent: drafter, rules, call: shell(command) })
const DENY = { decision: "deny", exception: "none" }
const denyRm = sealed({ [`${SH}(rm *)`]: DENY })
// No `"*"` written: what no rule names is the implied `ask` of the spec, so a written answer is told apart from it.
const denyRmAllow = sealed({ [`${SH}(rm *)`]: DENY }, "allow")
const denyRmOnly: RulesInput = { sealed: parseRulesBlock({ defaults: { rules: { [`${SH}(rm *)`]: DENY } } }), unsealed: { state: "absent" } }

describe("a written deny also plays on the command a part really runs", () => {
  it.each([
    "rm x",
    "rm",
    "rm  -rf   x",
    "sudo rm x",
    "sudo -u root -n rm x",
    "env rm x",
    "env -u FOO FOO=1 rm x",
    "FOO=1 BAR=2 rm x",
    "time rm x",
    "timeout 5 rm x",
    "timeout -s KILL 5 rm x",
    "nice -n 5 rm x",
    "nohup rm x",
    "command rm x",
    "exec rm x",
    "xargs -n 1 rm",
    "/bin/rm x",
    "./rm x",
    "'rm' x",
    '"rm" x',
    "\\rm x",
    "r''m x",
    "sudo env nohup timeout 3 /bin/rm x",
    "bash -c 'rm x'",
    'sh -lc "ls; rm x"',
    "sudo bash -c 'rm x'",
    "eval 'rm x'",
    "find . -exec rm {} \\;",
    "find . -name a -execdir rm {} +",
    "ls | xargs rm",
    "ls && sudo rm x",
    "ls; rm x > out",
    "ls && rm x 2>/dev/null",
    "echo $(rm x)",
    "(rm x)",
    "echo `rm x`",
    "$HOME/bin/rm x",
    "~/bin/rm x",
    "bash -euo pipefail -c 'rm x'",
    "bash -e -o pipefail -c 'rm x'",
    "bash -o pipefail -c 'rm x'",
    "bash --norc -c 'rm x'",
    "for f in a b; do rm $f; done",
    "if true; then rm x; fi",
    "if false; then ls; else rm x; fi",
    "while true; do rm x; done",
    "until false; do rm x; done",
    "! rm x",
    "{ rm x; }",
    "f() { rm x; }; f",
    "case $a in a) rm x;; esac",
    "ls <(rm x)",
    "cat <<EOF\n$(rm x)\nEOF",
    "bash <<'EOF'\nrm x\nEOF",
    "sudo bash <<EOF\nrm x\nEOF",
    'bash <<< "rm x"',
    "sudo sh <<< 'ls; rm x'",
    "sudo bash <<EOF\nrm x\nEOF",
    "env A=1 sh -s <<EOF\nrm x\nEOF",
    "bash -eu <<EOF\nrm x\nEOF",
    "bash -s <<< 'rm x'",
    "bash -s arg <<< 'rm x'",
    "bash - <<< 'rm x'",
    "echo $(( $(rm x) + 1 ))",
    "echo $(( `rm x` + 1 ))",
    'echo "$(( $(rm x) + 1 ))"',
    "echo $(( 1 + (2 * 3) )) $(rm x)",
    "$((rm x) ; ls)",
    "echo $((rm x) ; ls)",
    "(( n = $(rm x) ))",
    'echo ${x:-$(rm y)}',
    'echo "${x:-$(rm y)}"',
    "echo ${x:-`rm y`}",
    "echo ${x:-${y:-$(rm z)}}",
    "cat <<EOF\n$(( $(rm x) + 1 ))\nEOF",
    "cat <<EOF\n`rm x`\nEOF",
    'cat <<EOF\n${x:-$(rm y)}\nEOF',
    "trap 'rm x' EXIT",
  ])("%s", command => {
    const r = run(denyRm, command)
    expect(r.verdict, command).toBe("deny")
    expect(r.rule).toBe("defaults:agentproto/shell(rm *)")
  })

  it("the explanation names the command that was read, and what was set aside to get there", () => {
    const explained = explainPolicy({ agent: drafter, rules: denyRm, call: shell("sudo -u root rm x") })
    expect(explained.policy.reading).toEqual({ text: "rm x", doubtful: false, via: "sudo" })
    expect(explained.source).toContain("the rule played on the command read as `rm x` (through sudo)")
    expect(explainPolicy({ agent: drafter, rules: denyRm, call: shell("rm x") }).policy.reading).toBeUndefined()
  })
})

describe("a reading that is not certain asks a person and never refuses", () => {
  it.each([
    "echo 'unclosed; rm x",
    "$TOOL rm x",
    "sudo --unknown-option rm x",
    "sudo -Z rm x",
  ])("%s", command => {
    const r = run(denyRmOnly, command)
    expect(r.verdict, command).toBe("ask")
    expect(r.reading?.doubtful, command).toBe(true)
    expect(r.exception).toBeUndefined()
  })

  it("a doubt with no rule that concerns it changes nothing", () => {
    const unwritten = denyRmOnly
    for (const command of ["echo $(date)", "ls > out", "echo `date`", "(cd x; ls)", "echo 'unclosed", "$HOME/bin/tool a"]) {
      const r = run(unwritten, command)
      expect(r.verdict, command).toBe("ask")
      expect(r.reading, command).toBeUndefined()
      expect(r.impliedDefault, command).toBe(true)
    }
    expect(run(sealed({ [`${SH}(rm *)`]: DENY }, "allow"), "echo $(date)").verdict).toBe("allow")
  })
})

describe("an ask is read the same way, and an allow recognises nothing more", () => {
  const askRm = sealed({ [`${SH}(rm *)`]: "ask" }, "allow")
  it("an ask plays on a launched command, over a broad allow", () => {
    expect(run(askRm, "sudo rm x").verdict).toBe("ask")
    expect(run(askRm, "env X=1 /bin/rm x").verdict).toBe("ask")
    expect(run(askRm, "ls").verdict).toBe("allow")
  })
  it.each([
    "sudo git status",
    "env git status",
    "FOO=1 git status",
    "/usr/bin/git status",
    "timeout 5 git status",
    "bash -c 'git status'",
    "git status > out",
  ])("an allow written for the command does not cover %s", command => {
    const rules = sealed({ [`${SH}(git status*)`]: "allow" })
    expect(run(rules, command).verdict, command).toBe("ask")
    expect(run(rules, "git status").verdict).toBe("allow")
    expect(run(rules, "git status -s").verdict).toBe("allow")
  })
  it("an allow for a launcher does not allow what it launches under a deny", () => {
    const rules = sealed({ [`${SH}(sudo *)`]: "allow", [`${SH}(rm *)`]: DENY })
    expect(run(rules, "sudo rm x").verdict).toBe("deny")
    expect(run(rules, "sudo ls").verdict).toBe("allow")
  })
  it("a more precise allow still wins over a broader deny on the command that was read", () => {
    const rules = sealed({ [`${SH}(rm *)`]: DENY, [`${SH}(rm -rf /tmp/work/*)`]: "allow" })
    expect(run(rules, "rm -rf /tmp/work/a").verdict).toBe("allow")
    expect(run(rules, "sudo rm -rf /tmp/work/a").verdict).toBe("ask")
  })
})

describe("everyday commands that only mention a name keep their answer", () => {
  const rules = sealed({ [`${SH}(rm *)`]: DENY, [`${SH}(sudo *)`]: "ask", [`${SH}(curl *)`]: "ask" }, "allow")
  it.each([
    'git commit -m "rm -rf is dangerous"',
    "git commit -m 'fix: sudo rm -rf handling'",
    'git commit -m "remove the rm step; add curl docs"',
    'echo "sudo rm x"',
    "echo rm",
    "echo sudo",
    "grep rm file.txt",
    "grep -rn 'sudo rm' src",
    'git log --grep="rm x"',
    "git log --oneline -5",
    "ls -la",
    "man rm",
    "which rm",
    "type sudo",
    "printf 'rm x\\n'",
    "cat notes.md",
    "npm run build",
    "pnpm --filter @scope/pkg test",
    "make clean",
    'python3 -c "import os; os.remove(\'x\')"',
    "node -e \"console.log('rm x')\"",
    'echo "timeout 5 rm x"',
    "echo 'bash -c \"rm x\"'",
    "cd dir && ls",
    "cat a | head -5",
    "git status # rm x",
    "ssh host ls",
    "ls -l 2>&1",
    "sed -i 's/rm/RM/' file",
    "docker run --rm image",
    "terraform plan -out=plan",
    "bash script.sh",
    "bash -c 'echo hello'",
    "env",
    "env FOO=1 ls",
    "xargs echo",
  ])("%s", command => {
    const r = run(rules, command)
    expect(r.verdict, command).toBe("allow")
    expect(r.reading, command).toBeUndefined()
  })
})

describe("the readings themselves", () => {
  const readings = (command: string) => commandReadings(command, splitCompound(command).parts)
  it("a plain command has none besides the bare form", () => {
    expect(readings("git status -s")).toEqual([])
    expect(readings("ls").map(r => r.text)).toEqual(["ls "])
  })
  it("a quoted argument cannot forge the words that follow a program", () => {
    expect(readings('env git "rm -rf x"').map(r => r.text)).toContain("git 'rm -rf x'")
    expect(readings('env git "rm -rf x"').map(r => r.text)).not.toContain("git rm -rf x")
  })
  it("the bounds: a long line, a deep nesting and a long chain of launchers are read as doubtful, not skipped", () => {
    const long = `${"echo a; ".repeat(Math.ceil(READING_LIMITS.chars / 8) + 10)}sudo rm x`
    expect(long.length).toBeGreaterThan(READING_LIMITS.chars)
    expect(run(denyRmOnly, long).verdict).toBe("ask")
    expect(run(denyRmOnly, long).reading?.doubtful).toBe(true)
    let nested = "rm x"
    for (let i = 0; i < READING_LIMITS.depth + 3; i += 1) nested = `bash -c ${JSON.stringify(nested)}`
    expect(run(denyRmOnly, nested).verdict).toBe("ask")
    const chain = `${"sudo ".repeat(READING_LIMITS.launchers + 5)}rm x`
    expect(run(denyRmOnly, chain).verdict).toBe("ask")
    expect(run(denyRmOnly, chain).reading?.doubtful).toBe(true)
  })
  it("is linear: a hostile line is read in a short time", () => {
    const hostile = `${"sudo -u a ".repeat(2000)}rm x ${"'".repeat(5000)}`
    const many = Array.from({ length: 5000 }, (_, i) => `env c${i}`).join("; ")
    const t = Date.now()
    commandReadings(hostile, splitCompound(hostile).parts)
    commandReadings(many, splitCompound(many).parts)
    expect(Date.now() - t).toBeLessThan(2000)
  })
})

describe("the line is read as a shell reads it, so a name inside quotes or text is not a command", () => {
  const rules = denyRmAllow
  it.each([
    'grep -E "foo|rm" x 2>/dev/null',
    'echo "a; rm b" > out.txt',
    "echo 'a && rm b' >> out.txt",
    'cat > f <<\'EOF\'\nrm x\nEOF',
    'git commit -m "$(cat <<\'EOF\'\nfix: rm x\n\nsudo rm y\nEOF\n)"',
    "cat <<EOF\nrm x; rm y\nEOF",
    "cat <<-EOF\n\trm x\n\tEOF",
    "echo hi # rm x",
    "echo $((1 + 2))",
    "command -v rm",
    "command -V rm",
    "command -pv rm",
    "sudo -l",
    "sudo -v",
    "sudo -V",
    "sudo -k",
    "sudo -K",
    "sudo -l rm",
    "sudo --list",
    "[[ $x =~ (rm|ls) ]] && echo yes",
    "case $x in rm) echo no;; ls|cd) echo ok;; esac",
    "rm() { :; }",
    "echo 2>&1",
    "ls > /dev/null 2>&1 && echo ok",
    "(cd dir; ls)",
    "x=$(date) ; echo $x",
    "for f in rm sudo; do echo $f; done",
  ])("%s", command => {
    const r = run(rules, command)
    expect(r.verdict, command).toBe("allow")
    expect(r.reading, command).toBeUndefined()
  })
  it.each([
    "echo bash <<< 'rm x'",
    "grep -q bash <<< 'rm x'",
    "bash script.sh <<'EOF'\nrm x\nEOF",
    "bash script.sh <<< 'rm x'",
    "bash -c 'cat' <<< 'rm x'",
    "sudo bash -c 'cat' <<EOF\nrm x\nEOF",
    "sudo -s cat <<< 'rm x'",
    "env A=1 cat <<EOF\nrm x\nEOF",
    "cat <<< 'rm x' | wc",
    "echo $(( 1 + (2 * 3) ))",
    "(( n = 1 + 2 ))",
    "echo ${x:-a b}",
    "echo ${#x} ${x%%rm *}",
    "trap - EXIT",
    "trap 'echo bye' EXIT",
  ])("%s", command => {
    const r = run(rules, command)
    expect(r.verdict, command).toBe("allow")
    expect(r.reading, command).toBeUndefined()
  })
  it("the same forms stay questions when the rule is an ask, and the heredoc body that a shell reads is read", () => {
    const askRm = sealed({ [`${SH}(rm *)`]: "ask" }, "allow")
    expect(run(askRm, "cat <<EOF\nrm x\nEOF").verdict).toBe("allow")
    expect(run(askRm, "bash <<EOF\nrm x\nEOF").verdict).toBe("ask")
  })
})

describe("options before the subcommand do not hide it", () => {
  const rules = sealed({ [`${SH}(git push *)`]: DENY, [`${SH}(git reset *)`]: "ask" }, "allow")
  it.each([
    "git push origin main",
    "git -C /repo push origin main",
    "git -c core.x=1 push origin main",
    "git --no-pager -C /repo push origin main",
    "git --git-dir=/r/.git --work-tree=/r push origin main",
    "git -C/repo push origin main",
    "sudo git -C /repo push origin main",
  ])("%s", command => expect(run(rules, command).verdict, command).toBe("deny"))
  it("an option that is not known leaves the line a question, not a refusal", () => {
    const r = run(rules, "git --some-new-option push origin main")
    expect(r.verdict).toBe("ask")
    expect(r.reading?.doubtful).toBe(true)
  })
  it("another subcommand is left alone", () => {
    expect(run(rules, "git -C /repo status").verdict).toBe("allow")
    expect(run(rules, "git -C /repo reset --hard").verdict).toBe("ask")
  })
})

describe("what the tables cannot be made to fail on", () => {
  it.each(["constructor -x", "toString", "__proto__ x", "hasOwnProperty -a", "sudo constructor", "env __proto__", "valueOf --x y"])("a program named like an object member: %s", command => {
    expect(() => commandReadings(command, splitCompound(command).parts)).not.toThrow()
    expect(run(denyRmAllow, command).verdict).toBe("allow")
  })
  it("nested find -exec is bounded, not quadratic", () => {
    const deep = "find . -exec ".repeat(1200) + "rm x"
    expect(deep.length).toBeLessThanOrEqual(READING_LIMITS.chars)
    const t = Date.now()
    const r = commandReadings(deep, splitCompound(deep).parts)
    expect(Date.now() - t).toBeLessThan(500)
    expect(r.length).toBeLessThanOrEqual(READING_LIMITS.readings + READING_LIMITS.reserve)
  })
  it("a line that only repeats a launcher is read in a short time, whichever launcher", () => {
    const repeated = ["eval ", "sudo ", "env -S ", "bash -c ", "xargs ", "env ", "sh -c '", "find . -exec "]
    for (const unit of repeated) {
      const line = unit.repeat(Math.floor(15_000 / unit.length)) + "x"
      const t = Date.now()
      commandReadings(line, splitCompound(line).parts)
      expect(Date.now() - t, unit).toBeLessThan(150)
    }
  })
  it("a line past every bound is still read to its end", () => {
    const filler = "echo a; ".repeat(40_000)
    for (const line of [`${filler}sudo rm x`, `${"echo $(echo a) ".repeat(20_000)}sudo rm x`]) {
      expect(line.length).toBeGreaterThan(READING_LIMITS.work)
      const r = run(denyRmOnly, line)
      expect(r.verdict).toBe("ask")
      expect(r.reading?.doubtful).toBe(true)
    }
  })
  it("past the readings kept, a program is still read as the bare command", () => {
    const many = `${Array.from({ length: 600 }, (_, i) => `sudo echo ${i}`).join("; ")}; sudo rm x`
    const r = run(denyRmOnly, many)
    expect(r.verdict).toBe("ask")
    expect(r.reading?.doubtful).toBe(true)
  })
  it("an unclosed substitution or heredoc is read leniently and is doubtful", () => {
    for (const command of ["echo $(rm x", "echo `rm x", "cat <<EOF\nrm x"]) {
      const r = run(denyRmOnly, command)
      expect(["ask", "allow"], command).toContain(r.verdict)
      expect(r.verdict === "deny", command).toBe(false)
    }
  })
})
