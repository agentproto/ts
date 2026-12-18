# tool-call-guard example pack

This is a generic example rules pack for the guardpoint profile.

## Running the sample

After building `@agentproto/guardpoint`:

```sh
node examples/tool-call-guard/run.ts
```

`run.ts` loads this pack, evaluates a sample projection and prints the guard
verdict and the AIP-65 decision trace.

## Replaying the corpus

`cases/` holds the replay corpus, one YAML or JSON case per file. After building
the package, replay it through the CLI:

```sh
node packages/guardpoint/dist/cli.mjs replay examples/tool-call-guard --max-fp-rate 0.7
```

The corpus is green: every case matches its expected per-rule verdict. The
example corpus is small, so the false-positive statistical gate is relaxed;
the pack declares the default `maxFpRateUpper95: 0.1` ceiling, which
`--max-fp-rate` overrides, and with `0.10` a rule would need at least 35
expected-pass cases to prove that bound.
