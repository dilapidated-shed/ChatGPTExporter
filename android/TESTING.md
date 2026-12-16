# E1 Android platform boundary

The source uses three direct DEX callback classes from android-NDK, native C11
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
Safe Browsing remains enabled. Session credentials stay in the page closure;
replies remove credential fields and reflected tokens. Native logs contain
only fixed states and HTTP status numbers. E1 discards the bounded sanitized
probe response; archival capture belongs to E2/E3.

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
This is an explicit disposable emulator identity, not a production signer
selection or update-continuity claim. The arm64 production artifact stays
unsigned; E4 owns its stable identity, signing and delivery.

Host VM tests exercise the static page transport. Actual Android messaging
requires the separate emulator run. Neither proves physical TAB_P10 sign-in,
authenticated history coverage, export, resume or independent ai-ci acceptance.

PR #15 additionally builds the native archive coordinator and portable SHA-256
for Android arm64 and x86_64 as **separate libraries, not packaged export
features**. The first-party worker/UI-thread capture exchange has not yet been
wired into the Activity or emulator. See [CAPTURE_INTEGRATION.md](CAPTURE_INTEGRATION.md).

The SVITOO TAB_P10 is now the only active physical Android target. Its ABI,
storage, installed-signature continuity, mounted SD-card status and actual
runtime behavior must come from Cat Food observations, not device-model
guesswork. The historical C67 trial remains in Makefile for provenance but
is no longer a CI-selected release or acceptance target.

The native build explicitly uses NDK 29.0.14206865. The shared build-policy
record retains the unqualified ICK/JNI gap; these are NDK candidate builds,
not proof of an ICK-produced or independently accepted Android toolchain.
