// Phase 2 compatibility entry point.
//
// The original Phase 2 verification used a separate JSON/lease runtime. That
// authority is retired: all Phase 2 job state, leasing, cancellation, trusted
// verification and REVIEW_READY finalization now run on the corrected AR1A
// runtime. This script delegates to the executable revision verifier so the
// historical `verify:phase2-builder` command keeps working without maintaining a
// second authority.
//
// The verifier writes only to evidence/adaptive-platform/phase-2-revision/ and
// never rewrites the original Phase 2 evidence.

import './revision.js';
