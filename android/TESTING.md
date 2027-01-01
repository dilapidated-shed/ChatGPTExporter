# E1 Android platform boundary

The source uses four direct DEX callback classes from android-NDK, native C11
for the Activity/WebView lifecycle, and a static page transport. It introduces
no Java, Kotlin, Gradle or TypeScript application layer. The existing native
planner exclusively chooses read-only operations. The action-bar menu exposes
one explicit session check; no real request starts automatically.

The production shell opens chatgpt.com for interactive first-party sign-in.
Only the top-level chatgpt.com page can receive the private message port.
The exact HTTPS hosts auth.openai.com, setup.auth.openai.com, auth0.openai.com
and chat.openai.com can display a login page without a port. Verification at
challenges.cloudflare.com is permitted only as an embedded page. An embedded
navigation failure leaves the main status and session alone. No cookies,
redirect parameters, hostnames from intercepted URLs or page contents are logged.

Before session verification, **Open ChatGPT sign-in** starts a new
request for https://chatgpt.com/auth/login. The same action is in the menu.
It never forwards the blocked URL. Choose email if the account supports it.
Google, Apple and Microsoft sign-in cannot complete inside this WebView.
Signing into another app does not authenticate the exporter.

Use Check session on returning to ChatGPT, select the workspace and choose
Capture / resume. After capture use Save last captured workspace as JSON and
choose the private Drive destination. Verify the file separately from Drive.

Run `make -C android check-navigation` for the origin and frame decisions.
Emulator fixtures 13 and 14 block a simulated provider login during page
startup and after the page is ready. Both intercept every request, exercise
the recovery button, load a simulated first-party page with a cross-origin
verification frame and return to a synthetic workspace.
Physical login and remote Drive synchronization require separate trials.

TLS errors always cancel. File
and content access, mixed content, unsolicited windows and backup are disabled.
Safe Browsing remains enabled. Session credentials stay in the page closure.
The account probe sanitizes its reply before workspace selection. Capture
rejects a response containing credentials or reflected tokens to keep the
accepted archive bytes identical to the original response.

The port is created by native code, transferred only to the exact HTTPS
origin, and bound to the current main-document WebView instance. The injected
receiver runs only in the top frame. A random bootstrap handshake precedes
requests; callbacks from a revoked port cannot re-enable a later document.
Navigation closes the old port. The C protocol independently checks request
nonce, ID, byte limits, ordering and terminal state.

## Separate synthetic artifact

`CGW_WEBVIEW_SYNTHETIC` compiles a DIFFERENT test payload. It intercepts every
WebView request and automatically probes synthetic signed-in, signed-out,
expired HTTP 401, oversize and schema-drift fixtures. Production contains no
intent-controlled network substitution and never auto-probes.

The emulator-only package is `org.isomorphisms.chatgptexporter.e1fixture`.
It uses the existing public test certificate from Wegert revision
`dfa3751f0282cdf6a2083c97063b0e8e996d0d92`, certificate SHA-256
`de9b1d47c5a65e6d46a204b79dd9ee566b9d3c9832ba81ebc4213d3392e92ff9`,
matching android-NDK's maintained packaging fixture. No key is generated.
The ARM64 development build also uses this test identity. A production
signer and update continuity require separate verification.

Host VM tests exercise the static page transport. Actual Android messaging
requires the separate emulator run. Neither proves physical TAB_P10 sign-in,
authenticated history coverage, export, resume or independent ai-ci acceptance.

The Activity uses a native worker and a UI-thread callback for capture.
The emulator exercises restart, the Android document picker and the
offline reader against synthetic data. See [CAPTURE_INTEGRATION.md](CAPTURE_INTEGRATION.md).

For each physical device, check its ABI, storage and installed signer
against the proposed artifact. Record actual behavior separately from
host and emulator results.

The native build explicitly uses NDK 29.0.14206865. The shared build-policy
record retains the unqualified ICK/JNI gap; these are NDK candidate builds,
not proof of an ICK-produced or independently accepted Android toolchain.
