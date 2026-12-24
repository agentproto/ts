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
    "sudo -s bash <<EOF\nrm x\nEOF",
    "sudo -i bash <<< 'rm x'",
    "sudo -s -u root sh <<< 'rm x'",
    "sudo -s <<< 'rm x'",
    "env -S bash <<< 'rm x'",
    "env --split-string=bash <<< 'rm x'",
    "env --split-string 'sh -s' <<< 'rm x'",
    "env -S 'bash -s' <<EOF\nrm x\nEOF",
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
    "timeout -- 5 rm x",
    "timeout -s KILL -- 5 rm x",
    "env --split-string='rm x'",
    "env --split-string 'rm x'",
    "env -S'rm x'",
    "sudo -- rm x",
    "sudo --user=root rm x",
    "sudo --chroot /r rm x",
    "xargs -i rm {}",
    "xargs --replace rm {}",
    "xargs -I{} rm {}",
    "xargs --max-lines rm",
    "function f { rm x; }; f",
    "function f() { rm x; }; f",
    "f() { rm x; }; f",
    "coproc rm x",
    "coproc C { rm x; }",
    "time ! rm x",
    "time -p ! rm x",
    "echo `echo \\`rm x\\``",
    "$'rm' x",
    "$'\\x72m' x",
    "$'\\162m' x",
    "bash -c $'rm x'",
    "[[ -n $(rm x) ]]",
    "(( n = `rm x` ))",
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
  it("the bounds: a long line, a deep nesting and a long chain of launchers are read as doubtful, not skipped", { timeout: 30_000 }, () => {
    // A long line is read strictly to the end: what it runs is certain, so a deny refuses.
    const long = `${"echo a; ".repeat(Math.ceil(READING_LIMITS.chars / 8) + 10)}sudo rm x`
    expect(long.length).toBeGreaterThan(READING_LIMITS.chars)
    expect(run(denyRmOnly, long).verdict).toBe("deny")
    expect(run(denyRmOnly, long).reading?.doubtful).toBe(false)
    // Past the hard end it is read leniently, and doubtful.
    const huge = `sudo rm x; ${"echo a; ".repeat(Math.ceil(READING_LIMITS.hard / 8) + 10)}`
    expect(run(denyRmOnly, huge).verdict).toBe("ask")
    expect(run(denyRmOnly, huge).reading?.doubtful).toBe(true)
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
    "[[ rm == foo ]]",
    "for ((rm=0;rm<1;rm++)); do echo a; done",
    "bash -n -c 'rm x'",
    "bash -o noexec -c 'rm x'",
    "[[ $x == rm ]]",
    "[[ rm = foo || sudo = bar ]] && echo yes",
    "(( rm ))",
    "(( rm = 1, sudo += 2 ))",
    "[ rm = foo ]",
    "test rm = foo",
    "let rm=1",
    "let 'rm = 2'",
    "sudo -e /etc/hosts",
    "sudo --edit /etc/hosts",
    "echo bash <<< 'rm x'",
    "grep -q bash <<< 'rm x'",
    "bash script.sh <<'EOF'\nrm x\nEOF",
    "bash script.sh <<< 'rm x'",
    "bash -c 'cat' <<< 'rm x'",
    "sudo bash -c 'cat' <<EOF\nrm x\nEOF",
    "sudo -s cat <<< 'rm x'",
    "sudo -i cat <<EOF\nrm x\nEOF",
    "env -S cat <<< 'rm x'",
    "env --split-string='bash script.sh' <<< 'rm x'",
    "xargs sh <<< 'rm x'",
    "xargs bash -c 'cat' <<< 'rm x'",
    "sudo xargs sh <<< 'rm x'",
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
    // Past the budget of work but within the hard end: still read to its end, strictly.
    for (const line of [`${filler}sudo rm x`, `${"echo $(echo a); ".repeat(20_000)}sudo rm x`]) {
      expect(line.length).toBeGreaterThan(READING_LIMITS.work)
      expect(run(denyRmOnly, line).verdict).toBe("deny")
    }
    // Past the hard end: lenient and doubtful.
    for (const line of [`sudo rm x; ${"echo a; ".repeat(140_000)}`]) {
      const r = run(denyRmOnly, line)
      expect(r.verdict).toBe("ask")
      expect(r.reading?.doubtful).toBe(true)
    }
  })
  it("a long text given to a command stays text: no question for a file or a message that only mentions a name", () => {
    const prose = `${"Some notes about the work, one line of text.\n".repeat(500)}rm old things\n${"More text after it.\n".repeat(300)}`
    expect(prose.length).toBeGreaterThan(READING_LIMITS.chars)
    for (const line of [`cat > f.md <<'EOF'\n${prose}EOF`, `git commit -m "$(cat <<'EOF'\n${prose}EOF\n)"`, `cat > f.md <<EOF\n${prose}EOF`, `echo ${JSON.stringify(prose)} > f.md`]) {
      const r = run(denyRmAllow, line)
      expect(r.verdict, line.slice(0, 40)).toBe("allow")
      expect(r.reading).toBeUndefined()
    }
    // What a long line really runs is still read, strictly, to the end.
    const r = run(denyRmOnly, `${"echo a; ".repeat(3000)}sudo rm x`)
    expect(r.verdict).toBe("deny")
  })
  it("past the readings kept, a program is still read as the bare command", () => {
    const many = `${Array.from({ length: 600 }, (_, i) => `sudo echo ${i}`).join("; ")}; sudo rm x`
    const r = run(denyRmOnly, many)
    expect(r.verdict).toBe("ask")
    expect(r.reading?.doubtful).toBe(true)
  })
  it("openers repeated to the size of a line are read in a short time, at 16 000 characters and at 1 MiB", { timeout: 30_000 }, () => {
    const units = ["(", "((", "$((", "${x:-", "{ ", "$(", "`", '"', "'", "trap ", "trap 'a' "]
    for (const size of [16_000, 1_000_000]) {
      for (const unit of units) {
        const line = `${unit.repeat(Math.ceil(size / unit.length)).slice(0, size)} sudo rm x`
        const t = Date.now()
        commandReadings(line, splitCompound(line).parts)
        // A wide ceiling: this checks the growth, not the speed of the machine.
        expect(Date.now() - t, `${JSON.stringify(unit)} x ${size}`).toBeLessThan(size > 100_000 ? 2500 : 400)
      }
    }
  })
  it("an unclosed substitution or heredoc is read leniently and is doubtful", () => {
    for (const command of ["echo $(rm x", "echo `rm x", "cat <<EOF\nrm x"]) {
      const r = run(denyRmOnly, command)
      expect(["ask", "allow"], command).toContain(r.verdict)
      expect(r.verdict === "deny", command).toBe(false)
    }
  })
})

describe("what follows a construct is read whatever separates them", () => {
  // Every construct that ends with a word or a mark, followed by every way a command can follow it, glued or spaced: the command after it is found.
  const closers = ["[[ a ]]", "[[ (a) ]]", "[[ (a && b)]]", '[[ a == "]]" ]]', "[[ a =~ ^(rm|b)$ ]]", "[[ a =~ (b|c) ]]", "(( 1 ))", "(a)", "{ a; }", "f() { a; }", "a=(1 2)", "a+=(1)", "local a=(1)", "declare -a a=(1 2)", "x=$(a)", "echo 'a'", 'echo "a"', "case a in a) b;; esac", "if a; then b; fi", "while a; do b; done", "until a; do b; done", "for i in 1; do b; done", "true"]
  const separators = [";", " ;", "; ", " ; ", "&&", " && ", "||", " || ", "|", " | ", "&", " & ", "\n"]
  const cases = [...closers, ...closers.map(c => `$(${c})`), ...closers.map(c => `echo "$(${c})"`), ...closers.map(c => `\`${c}\``)].flatMap(c => separators.map(s => `${c}${s}sudo rm x`))
  it.each(cases)("%j", command => {
    const r = run(denyRm, command)
    expect(r.verdict, command).toBe("deny")
  })
  it.each([
    "if [[ a ]]; then sudo rm x; fi",
    "while [[ a ]]; do sudo rm x; done",
    "until [[ a ]]; do sudo rm x; done",
    "([[ a ]]); sudo rm x",
    "[[ a ]]&&sudo rm x",
    "[[ a ]]||sudo rm x",
    "[[ a ]]|sudo rm x",
    "[[ a =~ (b|c) ]] ; sudo rm x",
    "a=($(sudo rm x))",
    "a=(1 2); sudo rm x",
    "$([[ a ]]); sudo rm x",
    "x=$([[ a ]]&&echo 1); sudo rm x",
    '"$([[ a ]])"; sudo rm x',
    "[[ a ]]>>f; sudo rm x",
    "[[ a ]]&>f; sudo rm x",
    "a=(<(sudo rm x))",
    "a=(>(sudo rm x))",
    "[[ -f <(sudo rm x) ]]",
    "a=(1 # it's\n2); sudo rm x",
    "a=(1 # ) (\n2); sudo rm x",
    "a=(\n1\n$(sudo rm x)\n)",
    "declare -a a=(`sudo rm x`)",
    "[[ a ]]; [[ b ]]; sudo rm x",
  ])("%j", command => {
    expect(run(denyRm, command).verdict, command).toBe("deny")
  })
  it.each([
    "[[ a ]]>rm",
    "[[ a ]]<rm",
    "a=(rm x)",
    "a+=(rm x)",
    "local a=(rm x)",
    "declare -a a=(rm x)",
    "a=(\nrm\nx\n)",
    "a=(sudo rm x)",
    "declare -A a=([rm]=1)",
    "a[rm]=1",
    "[[ a =~ ^(rm|b)$ ]]",
    "if [[ rm == foo ]]; then echo yes; fi",
  ])("an array or a test only holds values: %j", command => {
    const r = run(denyRmAllow, command)
    expect(r.verdict, command).toBe("allow")
    expect(r.reading, command).toBeUndefined()
  })
  it("a test or a pattern left open is read as doubtful, never skipped", () => {
    const r = run(denyRmOnly, "[[ a == b ; sudo rm x")
    expect(r.verdict).not.toBe("allow")
    for (const c of ["[[ a ", "case a in a) sudo rm x"]) expect(commandReadings(c, splitCompound(c).parts).some(x => x.doubtful), c).toBe(true)
  })
})

describe("the options of a shell and the string of env -S are read as the program reads them", () => {
  it.each([
    "bash --rcfile -n -c 'rm x'",
    "bash --init-file -n -c 'rm x'",
    "bash --rcfile -n <<< 'rm x'",
    "bash -n +n -c 'rm x'",
    "bash -o noexec +o noexec -c 'rm x'",
    "bash -O extglob -c 'rm x'",
    "bash -eo pipefail -c 'rm x'",
    "bash -c 'rm x' -n",
    "zsh -o noexec +o noexec -c 'rm x'",
    "fish -C 'a' -c 'rm x'",
    "env -S 'rm\\_x'",
    "env --split-string='rm\\_-rf\\_x'",
    "env -S 'bash -c \"rm x\"'",
    "env -S 'A=1 rm x'",
    "env -S '-i rm x'",
    "env -S 'rm' x",
    "env -S 'sudo rm x'",
    "env -S 'rm' -S 'x'",
    "env -S '-i' -S 'rm x'",
    "env -S 'A=1' rm x",
    "env --split-string 'rm' --split-string=x",
    "env -iS 'rm x'",
    "bash --debug -c 'rm x'",
    "bash --debugger --norc --posix -c 'rm x'",
    "fish -C 'rm x' -c 'true'",
    "fish --init-command 'rm x' -c 'true'",
    "fish --init-command='rm x' -c true",
    "fish -C'rm x' -c true",
    "fish --command='rm x'",
    "fish --command 'rm x'",
    "fish -c'rm x'",
    "fish -C true -C 'rm x' -c true",
    "fish -d 'x' -c 'rm x'",
    "sh --debug -c 'rm x'",
    "env -S 'env -S \"rm x\"'",
    "env -S 'rm ${HOME}'",
    "env -S '\"rm\" x'",
  ])("found: %j", command => {
    expect(run(denyRm, command).verdict, command).toBe("deny")
  })
  it.each([
    "bash --unknown-option -n -c 'rm x'", "env -S 'rm \"unterminated'", "bash --unknown-option rm",
    // A letter, a long option or a value whose role the table of THAT shell does not establish is read as a line, doubtful.
    // The macOS and GNU `env` end a `#` comment with the value, not with the line; the lines after a newline are still read, doubtful, in case another `env` thinks otherwise.
    "env -S $'#c\\nrm x'", "env -S $'A=1 #c\\nrm x'",
    "bash -Z'rm x'", "bash --unknown='rm x'", "dash --debug -c 'rm x'", "zsh --nonexistent='rm x' -n", "ksh -R 'rm x' -n", "fish -s 'rm x'", "fish --unknown 'rm x'",
  ])("doubtful, so a question and never a refusal: %j", command => {
    const r = run(denyRmOnly, command)
    expect(r.verdict, command).toBe("ask")
    expect(r.reading?.doubtful, command).toBe(true)
  })
  it.each([
    "bash --rcfile /dev/null -n -c 'rm x'",
    "bash -n -c 'rm x'",
    "bash --rcfile -n -n -c 'rm x'",
    "bash -o noexec -c 'rm x'",
    "bash -n -o pipefail -c 'rm x'",
    "bash -c 'echo x' rm",
    "bash -- -c 'rm x'",
    "env -S 'echo hi; rm x'",
    "env -S 'echo hi && rm x'",
    "env -S 'echo hi | rm x'",
    "env -S 'echo #rm x'",
    "env -S 'echo\\c rm x'",
    "env -S 'echo \"rm x\"'",
    "env -S 'echo \\#' rm",
    "env -S 'echo hi' -S 'rm x'",
    "env -S 'echo' -S 'rm x'",
    "env -S 'A=1' -S 'rm x'",
    "env -S 'echo' -S 'rm' -S 'x'",
    "env -S 'A=1' -S 'rm' -S 'x'",
    "fish -c 'echo' rm x",
    "fish -d 'rm x' -c 'echo'",
    "fish -o 'rm x' -c 'echo'",
    "fish --debug-output 'rm x' -c 'echo'",
    "bash --rcfile 'rm x' -c 'echo'",
    "zsh -o 'rm x' -c 'echo'",
    "fish -n -C 'rm x'",
  ])("not a command: %j", command => {
    const r = run(denyRmAllow, command)
    expect(r.verdict, command).toBe("allow")
    expect(r.reading, command).toBeUndefined()
  })
})

describe("the exact readings of a line, nothing more", () => {
  const read = (c: string) => commandReadings(c, splitCompound(c).parts).map(r => `${r.via === "" ? "" : `${r.via}: `}${r.text}`)
  it.each<[string, string[]]>([
    ["[[ a ]]", []],
    ["[[ a ]];", []],
    ["[[ a ]]&&rm x", []],
    ["[[ a ]]; rm x", []],
    ["[[ a ]] && sudo rm x", ["sudo: rm x"]],
    ["[[ a ]]|sudo rm x", ["sudo: rm x"]],
    ["[[ a ]]\nsudo rm x", ["sudo: rm x"]],
    ["[[ a == b ]]; sudo rm x", ["sudo: rm x"]],
    ["[[ (a) ]]; sudo rm x", ["sudo rm x", "sudo: rm x"]],
    ["[[ a ]]>>f; sudo rm x", ["sudo rm x", "sudo: rm x"]],
    ["([[ a ]]); sudo rm x", ["sudo rm x", "sudo: rm x"]],
    ["while [[ a ]]; do sudo rm x; done", ["sudo rm x", "sudo: rm x"]],
    ["if [[ a ]]; then rm x; fi", ["rm x"]],
    ["(( 1 )); sudo rm x", ["sudo rm x", "sudo: rm x"]],
    ["a=(1 2); sudo rm x", ["sudo rm x", "sudo: rm x"]],
    ["echo 'a'; sudo rm x", ["echo a", "sudo: rm x"]],
  ])("%j", (command, expected) => {
    expect(read(command)).toEqual(expected)
  })
})

describe("xargs: an option whose value is optional may be followed by a number that is not its value", () => {
  // findutils (xargs(1)): `-l[max-lines]`, `--max-lines[=max-lines]`, `-i[replace-str]`, `--replace[=replace-str]`, `-e[eof-str]`, `--eof[=eof-str]` take their value only attached.
  it.each([
    "xargs --max-lines 2 rm x",
    "xargs --max-lines=2 rm x",
    "xargs -l 2 rm x",
    "xargs -l2 rm x",
    "xargs -i 3 rm x",
    "xargs --replace 3 rm x",
    "xargs -e 3 rm x",
    "xargs --eof 3 rm x",
    "xargs -n 2 --max-lines 2 rm x",
  ])("found: %j", command => {
    expect(run(denyRm, command).verdict, command).toBe("deny")
  })
  it("a word that is not a number after such an option is the command, as before", () => {
    expect(run(denyRmAllow, "xargs --max-lines echo rm x").verdict).toBe("allow")
  })
})

describe("a line that could not be read with certainty: the rule asks when the line holds the name it aims at", () => {
  // `zzcible` is a program that exists nowhere. `-j` is a letter, and `--zzopt` an option, that no table below has.
  const star = sealed({ [`${SH}(zzcible *)`]: DENY }, "allow")
  const exact = sealed({ [`${SH}(zzcible)`]: DENY }, "allow")
  const LAUNCHERS = ["sudo", "doas", "env", "time", "nohup", "command", "exec", "builtin", "setsid", "nice", "ionice", "timeout", "stdbuf", "xargs", "caffeinate"]
  // The words a launcher takes before the command (`timeout 5 cmd`).
  const given = (l: string): string => (l === "timeout" ? "5 " : "")
  // fish is not installed where this was written: its cases come from fish(1), not from a program that was run. The other shells were run (bash 3.2 and 5, zsh, dash, ksh).
  const SHELLS = ["sh", "bash", "zsh", "dash", "ksh", "ash", "fish"]
  const words40 = Array.from({ length: 40 }, (_, k) => `w${k}`).join(" ")
  const group = (before: string, after: string) => `-${"j".repeat(150)}${before}zzcible${after}${"j".repeat(150)}`
  const asks = (rules: RulesInput, command: string): void => {
    const r = run(rules, command)
    expect(r.verdict, command).toBe("ask")
    expect(r.reading?.doubtful, command).toBe(true)
  }
  const refuses = (rules: RulesInput, command: string): void => {
    const r = run(rules, command)
    expect(r.verdict, command).toBe("deny")
    expect(r.reading?.doubtful, command).toBe(false)
  }

  describe("the cases of the review: the rule is asked, not allowed", () => {
    it.each([
      // an option group with the command after a later letter
      "bash -jjjzzcible x", "bash -eZjjzzcible x",
      // past the words that were looked at one by one
      `sudo ${Array.from({ length: 20 }, (_, k) => `--zzopt${k}`).join(" ")} zzcible`,
      // in the middle of a very long group
      `sudo ${group("", " c")}`, `bash ${group("", " c")}`,
      // an env -S value whose tail was lost by a later unknown option, or by too many -S
      "env -S $'#c\\nzzcible x' --zzopt", `env ${Array.from({ length: 9 }, () => "-S $'#c\\nzzcible x'").join(" ")}`,
      // the value of an unknown option, as a line
      "sudo --zzopt 'echo hi; zzcible x'", "env --zzopt 'echo hi; zzcible x'",
    ])("%#: %j", command => {
      asks(star, command)
      asks(exact, command)
    })
    it("a value that a known option takes is part of what the line holds: the line is uncertain, so it asks (accepted)", () => {
      asks(star, "sudo --user=zzcible --zzopt ls")
    })
    it("the separator `--` ends the options: nothing is uncertain", () => {
      for (const l of LAUNCHERS) {
        refuses(star, `${l} -- ${given(l)}zzcible x`)
      }
    })
  })

  describe.each(LAUNCHERS)("%s", l => {
    // The unknown option, then `zzcible` at every place a command may be hidden.
    const forms = [
      `${l} --zzopt ${given(l)}zzcible x`,
      `${l} -j ${given(l)}zzcible x`,
      `${l} --zzopt=zzcible x`,
      `${l} -jzzcible x`,
      `${l} -jjjzzcible x`,
      `${l} ${group("", " x")}`,
      `${l} ${group("", "")} x`,
      `${l} --zzopt 'zzcible x'`,
      `${l} --zzopt 'echo hi; zzcible x'`,
      `${l} --zzopt 'zz''cible x'`,
      `${l} --zzopt ${words40} ${given(l)}zzcible x`,
      `${l} ${words40.split(" ").map(w => `--${w}`).join(" ")} zzcible`,
      ...(l === "env" ? [`env -S 'zzcible x' --zzopt`] : []),
    ]
    it.each(forms)("never allowed: %j", command => {
      expect(run(star, command).verdict, command).not.toBe("allow")
      // An exact rule on the bare name cannot concern a command that is certainly run with arguments.
      if (!command.startsWith("env -S 'zzcible x'")) expect(run(exact, command).verdict, command).not.toBe("allow")
    })
    it("an option after a command already found is that command's: nothing is uncertain", () => {
      for (const c of [`${l} ${given(l)}zzcible --zzopt x`, `${l} ${given(l)}zzcible -j x`, `${l} ${given(l)}zzcible --zzopt=v x`]) refuses(star, c)
    })
    it("an uncertain line that does not hold the name of the rule asks nothing", () => {
      for (const c of [`${l} --zzopt ${given(l)}echo hi`, `${l} -jecho hi`]) {
        expect(run(star, c).verdict, c).toBe("allow")
        expect(run(star, c).reading, c).toBeUndefined()
      }
    })
  })

  describe.each(SHELLS)("%s", sh => {
    const forms = [
      `${sh} --zzopt -c 'zzcible x'`,
      `${sh} -j -c 'zzcible x'`,
      `${sh} -j zzcible x`,
      `${sh} -jzzcible x`,
      `${sh} -jjjzzcible x`,
      `${sh} -eZjjzzcible x`,
      `${sh} ${group("", " x")}`,
      `${sh} --zzopt 'echo hi; zzcible x'`,
      `${sh} --zzopt ${words40} zzcible x`,
      `${sh} ${words40.split(" ").map(w => `--${w}`).join(" ")} -c 'zzcible x'`,
      ...(sh === "fish" ? [`fish -c 'echo' -j zzcible x`] : []),
    ]
    it.each(forms)("never allowed: %j", command => {
      expect(run(star, command).verdict, command).not.toBe("allow")
      expect(run(exact, command).verdict, command).not.toBe("allow")
    })
    it("words after a -c line are its arguments, not an option of the shell", () => {
      if (sh !== "fish") refuses(star, `${sh} -c 'zzcible x' --zzopt`)
    })
    it("an uncertain line that does not hold the name of the rule asks nothing", () => {
      expect(run(star, `${sh} -j -c 'echo hi'`).verdict).toBe("allow")
    })
  })

  describe("env long options: a unique prefix of GNU env is that option, an ambiguous or unknown one is uncertain", () => {
    // `env --help` of GNU coreutils 9.12: --argv0, --ignore-environment, --env0-from, --null, --unset, --chdir, --split-string, --block-signal, --default-signal, --ignore-signal, --list-signal-handling, --debug, --help, --version.
    it.each([
      "env --s='zzcible x'", "env --sp='zzcible x'", "env --split='zzcible x'", "env --split-string='zzcible x'",
      "env --s 'zzcible x'", "env --split 'zzcible x'", "env --split-string 'zzcible x'",
      "env --s='zzcible' x", "env --split='zzcible x' y", "env -i --s='zzcible x'",
      "env --u FOO zzcible x", "env --un=FOO zzcible x", "env --c /tmp zzcible x", "env --chd=/tmp zzcible x",
      "env --a x zzcible x", "env --argv0=x zzcible x", "env -a x zzcible x", "env --env0-from=f zzcible x", "env --e f zzcible x",
      "env --n zzcible x", "env --null zzcible x", "env --b zzcible x", "env --block zzcible x", "env --l zzcible x", "env --li zzcible x",
      "env --ignore-e zzcible x", "env --ignore-en zzcible x", "env --ignore-s zzcible x", "env --deb zzcible x", "env --default zzcible x",
    ])("exact: %j", command => refuses(star, command))
    it.each([
      "env --d zzcible x", "env --de zzcible x", "env --i zzcible x", "env --ig zzcible x", "env --ignore zzcible x", "env --zzopt zzcible x", "env --zzopt=zzcible x", "env --ss='zzcible x'", "env --splitx='zzcible x'",
    ])("ambiguous or unknown, so a question: %j", command => asks(star, command))
    it.each(["env --h zzcible x", "env --help zzcible x", "env --ve zzcible x", "env --version zzcible x"])("a lookup runs nothing: %j", command => {
      expect(run(star, command).verdict, command).toBe("allow")
    })
    it("another launcher does not take a prefix: its abbreviated long option is not established", () => {
      asks(star, "timeout --sig KILL 5 zzcible x")
    })
  })

  describe("zsh takes the name attached to -o and -O, bash does not", () => {
    it.each(["zsh -onullglob -c 'zzcible x'", "zsh -oglobdots -c 'zzcible x'", "zsh -Oextendedglob -c 'zzcible x'", "zsh -eonullglob -c 'zzcible x'", "zsh -onullglob -oglobdots -c 'zzcible x'"])("exact: %j", command => refuses(star, command))
    it("zsh -onoexec runs nothing, and +o noexec after it brings the run back", () => {
      expect(run(star, "zsh -onoexec -c 'zzcible x'").verdict).toBe("allow")
      expect(run(star, "zsh -onoexec +o noexec -c 'zzcible x'").verdict).toBe("deny")
    })
    it("bash and dash keep the next word as the name", () => {
      expect(run(star, "bash -o noexec -c 'zzcible x'").verdict).toBe("allow")
      expect(run(star, "dash -o noglob -c 'zzcible x'").verdict).toBe("deny")
    })
  })

  describe("an allow never hides a deny on an uncertain part", () => {
    const LINE = "bash -jjjzzcible danger"
    const SAFE = "bash -jjjzzcible safe x"
    const same = sealed({ [`${SH}(zzcible *)`]: DENY, [`${SH}(zzcible safe *)`]: "allow" }, "allow")
    const layers: RulesInput = { sealed: parseRulesBlock({ defaults: { "*": "allow", rules: { [`${SH}(zzcible *)`]: DENY } }, agents: { drafter: { rules: { [`${SH}(zzcible safe *)`]: "allow" } } } }), unsealed: { state: "absent" } }
    const loose: RulesInput = { sealed: parseRulesBlock({ defaults: { "*": "allow", rules: { [`${SH}(zzcible safe *)`]: "allow" } } }), unsealed: parseRulesBlock({ defaults: { rules: { [`${SH}(zzcible *)`]: DENY } } }) }
    it.each([["one layer", same], ["two layers", layers], ["an unsealed block", loose]])("%s: more precise allow, less precise deny", (_n, rules) => {
      asks(rules, LINE)
      asks(rules, SAFE)
    })
    it("witness: on a certain reading the more precise rule still wins", () => {
      for (const rules of [same, layers]) {
        expect(run(rules, "sudo zzcible safe x").verdict).toBe("allow")
        expect(run(rules, "sudo zzcible danger").verdict).toBe("deny")
      }
    })
    it("an ask and a deny that both match: the strictest counts, and the answer is one question", () => {
      const rules = sealed({ [`${SH}(zzcible *)`]: DENY, [`${SH}(zzcible safe *)`]: "ask" }, "allow")
      const r = run(rules, LINE)
      expect(r.verdict).toBe("ask")
      expect(r.ruleIds).toHaveLength(1)
      expect(r.reading?.doubtful).toBe(true)
    })
  })

  describe("the line an uncertain part keeps is the line it was read in", () => {
    it("a part that holds a -c line read whole keeps the text it was met in, not the one of the line it opened", () => {
      const rules = sealed({ [`${SH}(zzcible *)`]: DENY }, "allow")
      const line = "echo zzcible; bash --zzopt -c 'echo hi'"
      const part = commandReadings(line, splitCompound(line).parts).find(r => r.uncertain !== undefined && r.text.startsWith("bash"))
      expect(part?.uncertain?.raw).toBe(line)
      // The name is only in the outer text, as written.
      asks(rules, line)
    })
  })

  describe("a name written with $'...' that a bound stops us from decoding cannot be ruled out", () => {
    const quoteOnce = (t: string): string => "'" + t.replace(/'/g, "'\\''") + "'"
    const nest = (inner: string, levels: number): string => {
      let line = inner
      for (let k = 0; k < levels; k += 1) line = `bash -c ${quoteOnce(line)}`
      return line
    }
    const hidden = "$'zz\\x63ible' x"
    const filler = "a ".repeat(READING_LIMITS.hard / 2 + 10)
    it("the certain path decodes it: the name is found and refused", () => {
      refuses(star, hidden)
      refuses(exact, "$'zz\\x63ible'")
    })
    it.each([5, 7, 9])("%i nested bash -c, past the depth: the rule asks (pattern and exact)", levels => {
      asks(star, nest(hidden, levels))
      asks(exact, nest("$'zz\\x63ible'", levels))
    })
    it("with quotes and backslashes between the dollar and the quote", () => {
      asks(star, nest("$\\'zz\\x63ible' x", 7))
      asks(star, nest("$\"'\"'zz\\x63ible' x", 7))
    })
    // One line and one rule per test: each reads a line of more than 1 MiB, which takes a second or so.
    it.each([
      ["the name before the bound", `${hidden}; ${filler}`],
      ["the name past the bound", `${filler}; ${hidden}`],
    ] as const)("a line of more than 1 MiB, %s: the pattern rule asks", { timeout: 30_000 }, (_where, line) => {
      asks(star, line)
    })
    it.each([
      ["the name before the bound", `${hidden}; ${filler}`],
      ["the name past the bound", `${filler}; ${hidden}`],
    ] as const)("a line of more than 1 MiB, %s: the exact rule asks", { timeout: 30_000 }, (_where, line) => {
      asks(exact, line.replace(" x", ""))
    })
    it("a line with no opening of that kind and no name asks nothing", () => {
      expect(run(star, nest("echo hello", 7)).verdict).toBe("allow")
      expect(run(star, `${filler}; echo hi`).verdict).toBe("allow")
    })
  })

  describe("a name written with quotes or backslashes, in a part kept as written", () => {
    const quoteOnce = (t: string): string => "'" + t.replace(/'/g, "'\\''") + "'"
    const nest = (inner: string, levels: number): string => {
      let line = inner
      for (let k = 0; k < levels; k += 1) line = `bash -c ${quoteOnce(line)}`
      return line
    }
    const filler = "a ".repeat(READING_LIMITS.hard / 2 + 10)
    const crowd = `${Array.from({ length: 700 }, (_, k) => `sudo c${k} x`).join("; ")}; `
    const writings = ["zz''cible", "zz\\cible", "zz\\\ncible", 'zz""cible', "z\\z'c'ible"]
    describe.each(writings)("%j", name => {
      it("after 1 MiB, the pattern rule asks", { timeout: 30_000 }, () => {
        asks(star, `${filler}; ${name} x`)
      })
      it("after 1 MiB, the exact rule asks", { timeout: 30_000 }, () => {
        asks(exact, `${filler}; ${name}`)
      })
      it("after too many readings", () => {
        asks(star, `${crowd}${name} x`)
        asks(exact, `${crowd}${name}`)
      })
      it("past the depth", () => {
        asks(star, nest(`${name} x`, 7))
        asks(exact, nest(name, 7))
      })
    })
  })

  describe("the reasons that were left without a test", () => {
    const uncertainVia = (line: string): string[] => commandReadings(line, splitCompound(line).parts).filter(r => r.uncertain !== undefined).map(r => r.via)
    it("too many launchers", () => {
      expect(uncertainVia(`${"env ".repeat(READING_LIMITS.launchers + 1)}zzcible x`).some(v => v.endsWith("too many launchers"))).toBe(true)
    })
    it("quotes that could not be read", () => {
      expect(uncertainVia("echo 'abc; zzcible x").some(v => v.endsWith("quoting that could not be read"))).toBe(true)
    })
    // `unreadable` is the net under the whole reading (an exception inside it): no line was found that makes it throw, so it has no test.
  })

  describe("a line continuation is removed before anything is recognised", () => {
    const CONT = "\\\n"
    const quoteOnce = (t: string): string => "'" + t.replace(/'/g, "'\\''") + "'"
    const nest = (inner: string, levels: number): string => {
      let line = inner
      for (let k = 0; k < levels; k += 1) line = `bash -c ${quoteOnce(line)}`
      return line
    }
    const filler = "a ".repeat(READING_LIMITS.hard / 2 + 10)
    // Every command the scanner finds in the line, whatever the parts of the line are.
    const found = (line: string): Set<string> => new Set(commandReadings(line, []).map(r => r.text))

    it("the cases of the review: $ then a continuation then the quote, at depth 0, seven levels deep, and past 1 MiB", { timeout: 30_000 }, () => {
      const written = `$${CONT}'zz\\x63ible' x`
      asks(star, nest(written, 7))
      asks(exact, nest(`$${CONT}'zz\\x63ible'`, 7))
      asks(star, `${filler}; ${written}`)
      asks(exact, `${filler}; $${CONT}'zz\\x63ible'`)
      // depth 0: the line is read with certainty and the name is found
      refuses(star, written)
      refuses(exact, `$${CONT}'zz\\x63ible'`)
    })

    // Every sign, cut by a continuation, then `zzcible`; the same line with no cut gives the same commands.
    const signs: Array<[string, string]> = [
      ["$(", `echo $${CONT}(zzcible x)`],
      ["$((", `echo $${CONT}((1+$(zzcible x)))`],
      ["$(( cut inside", `echo $(${CONT}(1+$(zzcible x)))`],
      ["${", `echo $${CONT}{a:-$(zzcible x)}`],
      ["$'", `$${CONT}'zz\\x63ible' x`],
      ['$"', `$${CONT}"zzcible" x`],
      ["&&", `echo a &${CONT}& zzcible x`],
      ["||", `false |${CONT}| zzcible x`],
      ["|&", `echo a |${CONT}& zzcible x`],
      [";;", `case a in a) echo ;${CONT}; esac; zzcible x`],
      ["<<", `bash <${CONT}< EOF\nzzcible x\nEOF`],
      ["<<-", `bash <<${CONT}- EOF\n\tzzcible x\n\tEOF`],
      ["<(", `cat <${CONT}(zzcible x)`],
      [">(", `tee >${CONT}(zzcible x)`],
      ["&>", `echo a &${CONT}> f; zzcible x`],
      ["a word", `zzci${CONT}ble x`],
      ["a keyword", `i${CONT}f true; then zzcible x; fi`],
      ["a keyword (then)", `if true; the${CONT}n zzcible x; fi`],
      ["inside double quotes", `echo "$${CONT}(zzcible x)"`],
      ["inside ${ }", `echo \${a:-$${CONT}(zzcible x)}`],
    ]
    it.each(signs)("%s: the same commands are found as without the cut", (_sign, cut) => {
      const plain = cut.replaceAll(CONT, "")
      const seen = new Set([...found(cut)].map(t => t.replaceAll(CONT, "")))
      const lost = [...found(plain)].filter(t => !seen.has(t))
      expect(lost, cut).toEqual([])
      expect(run(star, cut).verdict, cut).toBe("deny")
      expect(run(star, plain).verdict, plain).toBe("deny")
    })

    describe("inside double quotes, and where a double-quoted text is read, it is removed too (each form was run with bash)", () => {
      // The name cut by a continuation, in the places a shell removes it; the rule is a pattern and an exact one.
      const forms = [
        `"zz${CONT}cible" x`, `$"zz${CONT}cible" x`, `"$(zz${CONT}cible x)"`, `echo "\${a:-$(zz${CONT}cible x)}"`, `echo "$(zzcible${CONT} x)"`,
        `bash <<EOF\nzz${CONT}cible x\nEOF`, `echo "a" $(zz${CONT}cible x)`,
      ]
      it.each(forms)("%j", form => {
        expect(run(star, form).verdict, form).toBe("deny")
        expect(run(exact, form.replace(/ x(?=["\n)}]|$)/g, "")).verdict, form).toBe("deny")
      })
      it("not inside $'...' or '...': the name is not zzcible there (checked with bash: command not found)", () => {
        expect(run(star, `$'zz${CONT}cible' x`).verdict).toBe("allow")
        expect(run(star, `'zz${CONT}cible' x`).verdict).toBe("allow")
      })
    })

    describe("a backslash before CR LF is not a continuation; the end of an unquoted here-document is found through continuations", () => {
      // [form with `zzcible x`, the same with `zzcible` alone]: the command runs in bash and zsh, at depth 0 and inside bash -c, with a pattern and an exact deny.
      const runs: Array<[string, string, string]> = [
        ["a backslash before CR LF protects the CR, the newline ends the command", "echo a \\\r\nzzcible x", "echo a \\\r\nzzcible"],
        ["the delimiter line cut by a continuation", "cat <<E\na\nE\\\n\nzzcible x\nE\n", "cat <<E\na\nE\\\n\nzzcible\nE\n"],
        ["a continuation, then the delimiter", "cat <<E\na\n\\\nE\nzzcible x\nE\n", "cat <<E\na\n\\\nE\nzzcible\nE\n"],
        ["<<- with a tab, the delimiter line cut", "cat <<-E\n\ta\n\tE\\\n\nzzcible x\nE\n", "cat <<-E\n\ta\n\tE\\\n\nzzcible\nE\n"],
        ["<<- with a tab, not cut", "cat <<-E\n\ta\n\tE\nzzcible x\nE\n", "cat <<-E\n\ta\n\tE\nzzcible\nE\n"],
      ]
      describe.each(runs)("%s", (_name, withArg, alone) => {
        it("depth 0", () => {
          expect(run(star, withArg).verdict, withArg).toBe("deny")
          expect(run(exact, alone).verdict, alone).toBe("deny")
        })
        it("inside bash -c", () => {
          expect(run(star, nest(withArg, 1)).verdict).toBe("deny")
          expect(run(exact, nest(alone, 1)).verdict).toBe("deny")
        })
      })
      it("a quoted delimiter joins nothing: the text stays text (witness)", () => {
        for (const form of ["cat <<'E'\na\nE\\\n\nzzcible x\nE\n", "cat <<\\E\na\nE\\\n\nzzcible x\nE\n"]) {
          expect(run(star, form).verdict, form).toBe("allow")
          expect(run(star, nest(form, 1)).verdict).toBe("allow")
        }
      })
      it("a here-document that is really text keeps its text (witness)", () => {
        expect(run(star, "cat <<E\nzzcible x\nE\n").verdict).toBe("allow")
      })
      it("an uncertain part is searched with and without the CR LF joined", { timeout: 30_000 }, () => {
        asks(star, `${filler}; zz\\\r\ncible x`)
        asks(star, `${filler}; zz\\\ncible x`)
      })
    })

    describe("coproc, function definitions and arrays are read by the next sign, however far it is (each form run with bash 5)", () => {
      const spaces = " ".repeat(45)
      // [form with an argument, the same with the command alone]: bash runs zzcible, at depth 0 and inside bash -c.
      const runs: Array<[string, string, string]> = [
        ["a continuation between the name and the brace", "coproc p \\\n{ zzcible x; }", "coproc p \\\n{ zzcible; }"],
        ["more than 30 blanks between the name and the brace", `coproc p${spaces}{ zzcible x; }`, `coproc p${spaces}{ zzcible; }`],
        ["the name is the command when a real newline separates it from the brace", "coproc zzcible\n{ echo x; }", "coproc zzcible\n{ echo x; }"],
        ["blanks around that newline", "coproc zzcible  \n  { echo x; }", "coproc zzcible  \n  { echo x; }"],
        ["a name, then if", "coproc p if zzcible x; then :; fi", "coproc p if zzcible; then :; fi"],
        ["a name, then while", "coproc p while zzcible x; do break; done", "coproc p while zzcible; do break; done"],
        ["a name, then until", "coproc p until zzcible x; do break; done", "coproc p until zzcible; do break; done"],
        ["a name, then for", "coproc p for i in 1; do zzcible x; done", "coproc p for i in 1; do zzcible; done"],
        ["a name, then select", "coproc p select i in a; do zzcible x; break; done </dev/null", "coproc p select i in a; do zzcible; break; done </dev/null"],
        ["a name, then case", "coproc p case a in a) zzcible x;; esac", "coproc p case a in a) zzcible;; esac"],
        ["a name, then a keyword cut by a continuation", "coproc p i\\\nf zzcible x; then :; fi", "coproc p i\\\nf zzcible; then :; fi"],
        // the cases that already held
        ["witness: a name and a brace", "coproc p { zzcible x; }", "coproc p { zzcible; }"],
        ["witness: no name", "coproc { zzcible x; }", "coproc { zzcible; }"],
        ["witness: a name and a subshell", "coproc p ( zzcible x )", "coproc p ( zzcible )"],
        ["witness: time is the command", "coproc time zzcible x", "coproc time zzcible"],
        ["witness: the command itself", "coproc zzcible x", "coproc zzcible"],
        ["witness: function, a newline, the brace", "function f\n{ zzcible x; }", "function f\n{ zzcible; }"],
      ]
      describe.each(runs)("%s", (_name, withArg, alone) => {
        it("depth 0", () => {
          expect(run(star, withArg).verdict, withArg).toBe("deny")
          expect(run(exact, alone).verdict, alone).toBe("deny")
        })
        it("inside bash -c", () => {
          expect(run(star, nest(withArg, 1)).verdict).toBe("deny")
          expect(run(exact, nest(alone, 1)).verdict).toBe("deny")
        })
      })
      // Read as a command when it is not one: a function being defined, the values of an array.
      const zzf = sealed({ [`${SH}(zzf *)`]: DENY, [`${SH}(zzf)`]: DENY }, "allow")
      it.each([
        "zzf(\\\n) { echo hi; }", `zzf(${spaces}) { echo hi; }`, "zzf() { echo hi; }", "zzf(\t) { echo hi; }",
        "zzf=\\\n(a b)", "zzf+=\\\n(a b)", "zzf=(a b)",
      ])("%j is not a command", form => {
        expect(run(zzf, form).verdict, form).toBe("allow")
        expect(run(zzf, nest(form, 1)).verdict).toBe("allow")
      })
      it.each(["arr=\\\n(zzcible x)", "arr+=\\\n(zzcible x)"])("%j: the elements are values, not commands", form => {
        expect(run(star, form).verdict, form).toBe("allow")
      })
      it("a comment starts after a continuation only when a blank is before it", () => {
        expect(run(star, "a=( x \\\n#c\n zzcible)").verdict).toBe("allow")
      })
    })

    describe("time is a reserved word, and the name of a coproc is a name however it is written (each form run with bash 5)", () => {
      const forms: Array<[string, string]> = [
        ["time if zzcible x; then :; fi", "time if zzcible; then :; fi"],
        ["time while zzcible x; do break; done", "time while zzcible; do break; done"],
        ["time until zzcible x; do break; done", "time until zzcible; do break; done"],
        ["time -p if zzcible x; then :; fi", "time -p if zzcible; then :; fi"],
        ["time -- while zzcible x; do break; done", "time -- while zzcible; do break; done"],
        ["time -p -- until zzcible x; do break; done", "time -p -- until zzcible; do break; done"],
        ["time ! if zzcible x; then :; fi", "time ! if zzcible; then :; fi"],
        ["! time if zzcible x; then :; fi", "! time if zzcible; then :; fi"],
        ["time time if zzcible x; then :; fi", "time time if zzcible; then :; fi"],
        ["time coproc zzcible x", "time coproc zzcible"],
        ["time coproc p { zzcible x; }", "time coproc p { zzcible; }"],
        ["time function f { zzcible x; }\nf", "time function f { zzcible; }\nf"],
        ["coproc 'p' { zzcible x; }", "coproc 'p' { zzcible; }"],
        ['coproc "p" if zzcible x; then :; fi', 'coproc "p" if zzcible; then :; fi'],
        ["coproc p'q' { zzcible x; }", "coproc p'q' { zzcible; }"],
        ["coproc \\p { zzcible x; }", "coproc \\p { zzcible; }"],
        ["coproc $'p' { zzcible x; }", "coproc $'p' { zzcible; }"],
        // what held before
        ["time zzcible x", "time zzcible"],
        ["time -p zzcible x", "time -p zzcible"],
        ["/usr/bin/time zzcible x", "/usr/bin/time zzcible"],
        ["'time' zzcible x", "'time' zzcible"],
        ["\\time zzcible x", "\\time zzcible"],
      ]
      describe.each(forms)("%j", (withArg, alone) => {
        it("depth 0", () => {
          expect(run(star, withArg).verdict, withArg).toBe("deny")
          expect(run(exact, alone).verdict, alone).toBe("deny")
        })
        it("inside bash -c", () => {
          expect(run(star, nest(withArg, 1)).verdict).toBe("deny")
          expect(run(exact, nest(alone, 1)).verdict).toBe("deny")
        })
      })
      it("a rule written on time plays, and so does one on the command it carries", () => {
        const onTime = sealed({ [`${SH}(time zzcible *)`]: DENY }, "allow")
        expect(run(onTime, "time if zzcible x; then :; fi").verdict).toBe("deny")
        const onTimeP = sealed({ [`${SH}(time -p zzcible *)`]: DENY }, "allow")
        expect(run(onTimeP, "time -p while zzcible x; do break; done").verdict).toBe("deny")
        const timed = sealed({ [`${SH}(time *)`]: { decision: "ask", exception: "none" } }, "allow")
        expect(run(timed, "time if true; then :; fi").verdict).toBe("ask")
      })
      it("time that is not at the start of a command is a word like any other (witness)", () => {
        expect(run(star, "echo time if zzcible x").verdict).toBe("allow")
        expect(run(star, "FOO=1 time zzcible x").verdict).toBe("deny")
      })
    })

    describe("what is not a continuation is left as it is", () => {
      it("in a comment, the next line is a command of its own", () => {
        refuses(star, `# a note \\${"\n"}zzcible x`)
        refuses(star, `echo hi # a note \\${"\n"}zzcible x`)
      })
      it("between single quotes it is text, not a name", () => {
        expect(run(star, `echo 'zz${CONT}cible' x`).verdict).toBe("allow")
        expect(run(star, `echo 'a ${CONT}' b`).verdict).toBe("allow")
      })
      it("an escaped backslash before a newline is not one", () => {
        expect(run(star, `echo \\\\${"\n"}zzcible x`).verdict).toBe("deny")
        expect(run(star, `echo zz\\\\${"\n"}cible x`).verdict).toBe("allow")
      })
    })
  })

  describe("an option no table of the program knows, before its subcommand", () => {
    const rules = sealed({ [`${SH}(git -C /x push *)`]: DENY }, "allow")
    it("a rule on the full written line asks", () => {
      asks(rules, "git -C /x --zzopt push origin")
      asks(rules, "git --zzopt -C /x push origin")
    })
    it("witness: a line with only known options is not doubtful", () => {
      const r = run(rules, "git -C /x status")
      expect(r.verdict).toBe("allow")
      expect(r.reading?.doubtful ?? false).toBe(false)
      expect(run(rules, "git -C /x push origin").verdict).toBe("deny")
    })
  })

  describe("the reason an uncertain part gives is the real one", () => {
    const deepLine = ((): string => { let l = "zzcible x"; for (let k = 0; k < 7; k += 1) l = "bash -c '" + l.replace(/'/g, "'\\''") + "'"; return l })()
    const uncertainVia = (line: string): string[] => commandReadings(line, splitCompound(line).parts).filter(r => r.uncertain !== undefined).map(r => r.via)
    it("an option that is not known", () => {
      expect(uncertainVia("sudo --zzopt zzcible")[0]).toContain("an option that is not known")
    })
    it("a bound on the readings", () => {
      const line = `${Array.from({ length: 700 }, (_, k) => `sudo c${k} x`).join("; ")}; zzcible x`
      expect([...new Set(uncertainVia(line))]).toEqual(["too many readings"])
    })
    it("the depth", () => {
      expect(uncertainVia(deepLine).some(v => v.includes("too deep"))).toBe(true)
    })
    it("a line that is too long", { timeout: 30_000 }, () => {
      expect(uncertainVia(`${"a ".repeat(READING_LIMITS.hard / 2 + 10)}; zzcible x`).some(v => v.includes("too long"))).toBe(true)
    })
    it("env -S that could not be read", () => {
      expect(uncertainVia("env -S 'a \\q zzcible'").some(v => v.includes("env -S"))).toBe(true)
    })
  })

  describe("bounds", () => {
    it("a line whose readings go past the bound asks when it holds the name", () => {
      const command = `sudo ${Array.from({ length: 2000 }, (_, k) => `-j${"k".repeat(60)}${k}`).join(" ")} zzcible x`
      const start = Date.now()
      asks(star, command)
      expect(Date.now() - start).toBeLessThan(5000)
      const n = commandReadings(command, splitCompound(command).parts).length
      expect(n).toBeLessThanOrEqual(READING_LIMITS.readings + READING_LIMITS.reserve + READING_LIMITS.heads + 1)
    })
  })
})

// Families found by comparing the reading with bash (5.x, 3.2) and zsh on written and random lines: what a shell runs, the reading finds, or asks about.
describe("what a shell runs that is hidden by how a blank, a comment or a substitution is written", () => {
  const star = sealed({ [`${SH}(zzcible *)`]: DENY }, "allow")
  const exact = sealed({ [`${SH}(zzcible)`]: DENY }, "allow")
  const quoteOnce = (t: string): string => "'" + t.replace(/'/g, "'\\''") + "'"
  /** The line is read with the program found (a refusal) or with a question: it is never let through as allowed. */
  const caught = (rules: RulesInput, line: string): void => { expect(["deny", "ask"], line).toContain(run(rules, line).verdict) }
  const both = (line: string): void => {
    const bare = line.replace(/zzcible x/, "zzcible")
    caught(star, line)
    caught(exact, bare)
    caught(star, `bash -c ${quoteOnce(line)}`)
    caught(exact, `bash -c ${quoteOnce(bare)}`)
  }
  const found = (line: string): boolean => commandReadings(line, []).some(r => /^zzcible( |$)/.test(r.text))

  // `\r`, `\f`, `\v` and the Unicode spaces are letters for a shell: only a space, a tab and the newline are blanks.
  describe("a carriage return is a letter of a word, not a blank", () => {
    it.each([": \r#; zzcible x", ": a\r#; zzcible x", "\r#; zzcible x", "a=\r1 zzcible x", ": \r\\\n#; zzcible x"])("%j", line => {
      expect(found(line)).toBe(true)
      both(line)
    })
    it("a form feed, a vertical tab and a no-break space are letters too", () => {
      for (const sp of ["\f", "\v", "\u00a0", "\u2003"]) expect(found(`: ${sp}#; zzcible x`), JSON.stringify(sp)).toBe(true)
    })
  })

  // A command substitution without a subshell (bash 5.3), read like `$( … )` up to the `}` that closes it.
  describe("${ cmd; } is code", () => {
    it.each([
      ": ${ zzcible x; }",
      ": ${ zzcible x\n}",
      ": ${\nzzcible x; }",
      ": ${| zzcible x; }",
      'echo "${ zzcible x; }"',
      "cat <<E\n${ zzcible x; }\nE",
      ": ${q:-${ zzcible x; }}",
      ": ${ { :; }; zzcible x; }",
    ])("%j", line => {
      expect(found(line)).toBe(true)
      both(line)
    })
    it("a `${` followed by a letter is a parameter, not code", () => {
      expect(found("echo ${HOME:-zzcible x}")).toBe(false)
    })
  })

  describe("<( ) and >( ) inside ${ } outside quotes run", () => {
    it.each([": ${q:-<(zzcible x)}", ": ${q:-$>(zzcible x)}", ": ${q:-$<(zzcible x)}"])("%j", line => {
      expect(found(line)).toBe(true)
      both(line)
    })
    it("inside double quotes bash runs nothing: nothing is read", () => {
      expect(found(': "${q:-<(zzcible x)}"')).toBe(false)
    })
  })

  // One place says where a comment starts, for the main reading and for arrays.
  describe("a # in an array starts a comment only at the start of a word", () => {
    it.each([
      "a=(b #)\n); zzcible x",
      "a=(b \\\n#)\n); zzcible x",
      "a=(#)\n); zzcible x",
      "a=(b\n#)\n); zzcible x",
    ])("%j", line => {
      expect(found(line)).toBe(true)
    })
    // The `#` that follows the `(` of the array after one or several line continuations is a comment: the rest of the line is not read.
    it.each([
      "a=(\\\n#) zzcible x\n)",
      "a=(\\\n\\\n\\\n#) zzcible x\n)",
      "a+=(\\\n#) zzcible x\n)",
      "declare -a a=(\\\n#) zzcible x\n)",
      "declare -a a=(\\\n\\\n#) zzcible x\n)",
    ])("a # after the opening ( and line continuations is a comment: %j", line => {
      expect(found(line)).toBe(false)
    })
    it("with another ( before the #, it is no comment: %j", () => {
      expect(found("a=(\\\n(#) zzcible x\n)")).toBe(true)
    })
    it("a # inside a word, or after an escaped blank, is no comment", () => {
      expect(found("a=(b#)); zzcible x")).toBe(true)
      expect(found(": a\\ #; zzcible x")).toBe(true)
      expect(found(": $(:)#; zzcible x")).toBe(true)
    })
  })

  describe("time stays on the command that replaces its own", () => {
    it.each(["time function f { :; }\nf", "time case a in a) :;; esac", "time f() { :; }\nf", "time -p function g { zzcible x; }\ng"])("%j", line => {
      const texts = commandReadings(line, []).map(r => r.text)
      expect(texts.some(t => t === "time" || t.startsWith("time ")), JSON.stringify(texts)).toBe(true)
      expect(run(sealed({ [`${SH}(time *)`]: DENY }, "allow"), line).verdict, line).toBe("deny")
    })
  })

  // A fixed set drawn from the random lines compared with bash 5 (none runs a shell here): each one a shell ran, and each is read or asked about.
  describe("lines drawn at random, each run by bash", () => {
    const drawn = [
            ": ${q:-$(zzcible x)}\r", ": ${ zzcible x; } #n\n", "f() { zzcible x; }\nf", "a=(b #)\n)\nzzcible x",
      "coproc p { zzcible x; }", ": <(zzcible x)\r", "eval 'zzcible x'", "! zzcible x\f", "while zzcible x; do break; done",
      "until zzcible x\r; do break; done", ": \"$(zzcible x)\"\v", "[[ -n $(zzcible x) ]]", "(( $(zzcible x; echo 1) ))", ": $(( $(zzcible x; echo 1) + 1 ))",
      ": <<E\nt $(zzcible x)\nE", ": a#b; zzcible x", ": # n\nzzcible x", ": 'q'; zzcible x", ": \"q\\\"q\"; zzcible x", ": $'q\\'q'; zzcible x",
      ": q\\'q; zzcible x", ": ${#a}; zzcible x", ": $((1<<2)); zzcible x", ": >o; zzcible x", ">o zzcible x", "2>&1 zzcible x", ": &>o; zzcible x",
      "a[0]=1 ; zzcible x", "zzcible x\nb=(y)", "zzcible x; b=')'", "time -p ${ zzcible x; }", ": ${ zzcible x; }\r", "\u00a0\\\n#; zzcible x",
      "\r\\\n#; zzcible x", "(\\\n#\nzzcible x)", ": $\\\n#; zzcible x", "a=\u00a01 zzcible x", ": ${\tzzcible x; }", "coproc zzcible x", "zzcible x & :",
      "time -p ((# $(case a in (b) :;; a) zzcible x; esac; echo 1) ))", "(( $(case a in a) zzcible x;; esac) ))", ": ${ zzcible x; }}", ": ${ zzcible x;}",
      ": | zzcible x", ": && zzcible x", "! : || zzcible x", "if :; then zzcible x; fi",
    ]
    it.each(drawn)("%j", line => {
      expect(commandReadings(line, []).some(r => /^zzcible( |$)/.test(r.text) || r.doubtful || r.uncertain !== undefined), line).toBe(true)
    })
  })
})

describe("a line of 1 MiB is read in a time that grows with its length", () => {
  const forms: Array<[string, (n: number) => string]> = [
    ["spaces", n => `echo a${" ".repeat(n)}b`],
    ["tabs", n => "a\t".repeat(n / 2)],
    ["line continuations", n => `echo${"\\\n".repeat(n / 2)}#`],
    ["backslashes", n => `echo ${"\\".repeat(n)}`],
    ["nested ${ ", n => `: ${"${ ".repeat(n / 3)}`],
    ["nested ${x ", n => `: ${"${x ".repeat(n / 4)}`],
    ["case patterns", n => `case a in ${"(a) x;; ".repeat(n / 8)}esac`],
    ["# after blanks", n => `echo${" ".repeat(n)}#x`],
    ["many # after blanks", n => `echo ${" #".repeat(n / 2)}`],
    ["a long a=(", n => `a=(${" b".repeat(n / 2)})`],
    ["comments in a long a=(", n => `a=(${" #\n".repeat(n / 2)})`],
    ["newlines", n => "echo\n".repeat(n / 5)],
  ]
  it.each(forms)("%s", { timeout: 60_000 }, (_name, make) => {
    const line = make(1_000_000)
    const t = Date.now()
    commandReadings(line, [])
    // A wide ceiling: this checks the growth (a quadratic read of 1 MiB takes minutes), not the speed of the machine.
    expect(Date.now() - t).toBeLessThan(30_000)
  })
})
