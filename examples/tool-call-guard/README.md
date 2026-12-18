# tool-call-guard example pack

This is a generic example rules pack for the guardpoint profile.

## Running the sample

After building `@agentproto/guardpoint`:

```sh
node examples/tool-call-guard/run.ts
```

`run.ts` loads this pack, evaluates a sample projection and prints the guard
verdict and the AIP-65 decision trace.
