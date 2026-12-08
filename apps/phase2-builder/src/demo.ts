// Phase 2 compatibility demo entry point.
//
// The original Phase 2 demo exercised the retired JSON/lease runtime. That
// authority is retired: this demo runs the corrected AR1A-backed pipeline
// through the executable revision verifier, which creates the three task kinds,
// runs the constrained backend oracle, pins the verifier key and finalizes only
// through the AR1A transaction.
//
// Output goes to evidence/adaptive-platform/phase-2-revision/ only. The original
// Phase 2 evidence directory is left untouched.

import './revision.js';
