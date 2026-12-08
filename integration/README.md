# integration

End-to-end tests against the built package (`dist/`) and a real standalone OMP host: `npm run test:integration`
builds and runs them, `npm run test:integration:built` reuses an existing build. The OMP tests need
`RERAIL_OMP_EXECUTABLE`, the path `node scripts/host/install-omp-host.mjs` installs and prints.
On Linux, `daemon/git-environment.test.ts` uses Bubblewrap to run setup where Git is absent. Install `bubblewrap` through
your package manager and make sure `bwrap` can create a user namespace as your ordinary user. On Ubuntu 24.04,
AppArmor may need a profile that allows user namespaces for `bwrap` only. Set `RERAIL_TEST_BWRAP` to the absolute
path of a private install if `bwrap` is not on `PATH`.

They import `src/` only through a layer's `index.ts` (`npm run check:boundaries`). Shared helpers, such as the OMP
test host and the cross-host parity harness, live in `support/`.
