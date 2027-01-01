/* Android platform adapter. Native archive semantics live in ../native. */
#define _GNU_SOURCE
#include <jni.h>
#include <android/log.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <pthread.h>
#include <limits.h>
#include <sys/stat.h>
#include <time.h>
#include "cgw_webview_capture.h"
#include "cgw_json.h"
#include "cgw_sha256.h"
#include "cgw_webview_bridge.h"
#include "cgw_reader.h"
#include "cgw_navigation.h"

#define ACTIVITY "org/isomorphisms/webview/BridgeActivity"
#define CLIENT "org/isomorphisms/webview/BridgeClient"
#define CALLBACK "org/isomorphisms/webview/BridgeMessageCallback"
#define TAG "CGW-E1"
static jobject activity, webview, active_port, status_view;
static cgw_webview_bridge *bridge;
static char bootstrap[33];
static int port_verified;
static pthread_mutex_t platform_mutex = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t platform_changed = PTHREAD_COND_INITIALIZER;
static JavaVM *java_vm;
static jobject workspace_view, ui_handler, ui_task, export_uri;
static jobject capture_root, sign_in_button;
static int blocked_main_page; /* UI thread only */
static pthread_t archive_worker;
static int worker_joinable, capture_running, capture_paused, capture_stopped;
static int request_waiting, dispatch_pending, worker_action;
static cgw_webview_result request_result;
static cgw_webview_command pending_command;
static char account_ids[64][257], selected_workspace[257], archive_root[PATH_MAX], selection_file[PATH_MAX];
static char account_labels[64][512];
static unsigned account_count;
static unsigned char account_bytes[262144];
static size_t account_used;
static char worker_status[256];
static JNIEnv *worker_env;
static int account_sink(void *, const unsigned char *, size_t);
static int accept_accounts(JNIEnv *);
static int archive_initialize(JNIEnv *);
static void archive_start(JNIEnv *, int);
static void archive_choose_destination(JNIEnv *, int);
static void archive_activity_result(JNIEnv *, jint, jint, jobject);
static void archive_ui_run(JNIEnv *);
static void archive_shutdown(JNIEnv *);
static cgw_capture_bounds android_bounds(void);
static void reader_close(JNIEnv *);
static jobject context_view(JNIEnv *, const char *);
#ifdef CGW_WEBVIEW_SYNTHETIC
#include <stdatomic.h>
static atomic_int fixture;
#endif

static jmethodID method(JNIEnv *env, jobject object, const char *name,
                         const char *signature)
{
    if (object == NULL || (*env)->ExceptionCheck(env)) return NULL;
    jclass cls = (*env)->GetObjectClass(env, object);
    if (!cls) return NULL;
    jmethodID result = (*env)->GetMethodID(env, cls, name, signature);
    (*env)->DeleteLocalRef(env, cls);
    return result;
}

static jobject construct(JNIEnv *env, const char *name)
{
    jclass cls = (*env)->FindClass(env, name);
    if (!cls) return NULL;
    jmethodID init = (*env)->GetMethodID(env, cls, "<init>", "()V");
    jobject object = init ? (*env)->NewObject(env, cls, init) : NULL;
    (*env)->DeleteLocalRef(env, cls);
    return object;
}

static int read_saved_entry(JNIEnv *env, jobject intent)
{
    jmethodID get = method(env, intent, "getAction", "()Ljava/lang/String;");
    jstring action = get ? (*env)->CallObjectMethod(env, intent, get) : NULL;
    const char *value = action ? (*env)->GetStringUTFChars(env, action, NULL) : NULL;
    int result = value && !strcmp(value, "org.isomorphisms.chatgptexporter.READ_SAVED");
    if (value) (*env)->ReleaseStringUTFChars(env, action, value);
    if (action) (*env)->DeleteLocalRef(env, action);
    return result;
}

static void remember_entry(JNIEnv *env, jobject self, const char *action)
{
    jmethodID get = method(env, self, "getIntent", "()Landroid/content/Intent;");
    jobject intent = get ? (*env)->CallObjectMethod(env, self, get) : NULL;
    jmethodID set_action = method(env, intent, "setAction", "(Ljava/lang/String;)Landroid/content/Intent;");
    jstring value = (*env)->NewStringUTF(env, action);
    if (set_action && value) (*env)->CallObjectMethod(env, intent, set_action, value);
    jmethodID set = method(env, self, "setIntent", "(Landroid/content/Intent;)V");
    if (intent && set) (*env)->CallVoidMethod(env, self, set, intent);
    if (value) (*env)->DeleteLocalRef(env, value);
    if (intent) (*env)->DeleteLocalRef(env, intent);
}

static int entropy(void *context, unsigned char *bytes, size_t length)
{
    (void)context;
    int fd = open("/dev/urandom", O_RDONLY | O_CLOEXEC);
    if (fd < 0) return 0;
    size_t offset = 0;
    while (offset < length) {
        ssize_t count = read(fd, bytes + offset, length - offset);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) { close(fd); return 0; }
        offset += (size_t)count;
    }
    close(fd);
    return 1;
}

static void report(const char *result)
{
    /* Never log URLs, page bodies, credentials, nonces or message contents. */
    __android_log_print(ANDROID_LOG_INFO, TAG, "%s", result);
}

static void show_status(JNIEnv *env, const char *text)
{
    if (!activity) return;
    jmethodID title = method(env, status_view, "setText", "(Ljava/lang/CharSequence;)V");
    jstring value = (*env)->NewStringUTF(env, text);
    if (title && value) (*env)->CallVoidMethod(env, status_view, title, value);
    if (value) (*env)->DeleteLocalRef(env, value);
}

static cgw_destination page_destination(JNIEnv *env, jstring value)
{
    if (!value) return CGW_EXTERNAL_PAGE;
    const char *url = (*env)->GetStringUTFChars(env, value, NULL);
    cgw_destination destination = navigation_destination(url);
    if (url) (*env)->ReleaseStringUTFChars(env, value, url);
    return destination;
}

static int trusted_url(JNIEnv *env, jstring value)
{
    return page_destination(env, value) == CGW_CHATGPT_PAGE;
}

static void offer_sign_in(JNIEnv *env, int visible)
{
    if (!sign_in_button) return;
    jmethodID set = method(env, sign_in_button, "setVisibility", "(I)V");
    if (set) (*env)->CallVoidMethod(env, sign_in_button, set, visible ? 0 : 8);
}

static int current_document(JNIEnv *env, jobject view)
{
    if (!webview || !(*env)->IsSameObject(env, webview, view)) return 0;
    jmethodID get = method(env, view, "getUrl", "()Ljava/lang/String;");
    if (!get) return 0;
    jstring url = (*env)->CallObjectMethod(env, view, get);
    int valid = trusted_url(env, url);
    if (url) (*env)->DeleteLocalRef(env, url);
    return valid;
}

static void revoke(JNIEnv *env)
{
    if (capture_running && worker_action == 0) {
        capture_stopped = 1; request_waiting = 0;
        request_result = CGW_WEBVIEW_NAVIGATION_CANCELLED;
        pthread_cond_broadcast(&platform_changed);
    }
    account_count = 0;
    port_verified = 0;
    if (active_port) {
        jmethodID close = method(env, active_port, "close", "()V");
        if (close) (*env)->CallVoidMethod(env, active_port, close);
        (*env)->DeleteGlobalRef(env, active_port);
        active_port = NULL;
    }
    if (bridge && cgw_webview_bridge_navigation_started(bridge) == CGW_WEBVIEW_NAVIGATION_CANCELLED)
        report("navigation:request_cancelled");
    memset(bootstrap, 0, sizeof(bootstrap));
}

static void post(JNIEnv *env, jobject port, const char *wire)
{
    jclass cls = (*env)->FindClass(env, "android/webkit/WebMessage");
    if (!cls) return;
    jmethodID init = (*env)->GetMethodID(env, cls, "<init>", "(Ljava/lang/String;)V");
    jstring text = (*env)->NewStringUTF(env, wire);
    jobject message = init && text ? (*env)->NewObject(env, cls, init, text) : NULL;
    jmethodID send = method(env, port, "postMessage", "(Landroid/webkit/WebMessage;)V");
    if (message && send) (*env)->CallVoidMethod(env, port, send, message);
    if (message) (*env)->DeleteLocalRef(env, message);
    if (text) (*env)->DeleteLocalRef(env, text);
    (*env)->DeleteLocalRef(env, cls);
}

static void probe(JNIEnv *env)
{
    if (capture_running) { show_status(env, "Pause or finish capture before checking the session"); return; }
    if (!bridge || !port_verified || !current_document(env, webview)) {
        report("probe:not_ready");
        show_status(env, "Session unavailable. Finish signing in or reopen sign-in.");
        offer_sign_in(env, 1);
        return;
    }
    cgw_input input = { .operation = CGW_ACCOUNTS_LIST };
    cgw_webview_command command;
    cgw_webview_result result = cgw_webview_bridge_begin(
        bridge, &input, account_sink, NULL, &command);
    if (result != CGW_WEBVIEW_OK) { report(cgw_webview_result_name(result)); show_status(env, "Session check unavailable - wait or reload the page"); return; }
    account_used = 0; account_count = 0;
    show_status(env, "Checking session...");
    post(env, active_port, command.wire);
}

static char *asset(JNIEnv *env, const char *name)
{
    jmethodID get = method(env, activity, "getAssets", "()Landroid/content/res/AssetManager;");
    if (!get) return NULL;
    jobject assets = (*env)->CallObjectMethod(env, activity, get);
    jmethodID open = method(env, assets, "open", "(Ljava/lang/String;)Ljava/io/InputStream;");
    jstring path = (*env)->NewStringUTF(env, name);
    jobject stream = open && path ? (*env)->CallObjectMethod(env, assets, open, path) : NULL;
    jmethodID read_method = method(env, stream, "read", "([B)I");
    char *result = calloc(65537, 1);
    jbyteArray chunk = (*env)->NewByteArray(env, 4096);
    size_t length = 0;
    int valid = result && chunk && read_method;
    while (valid) {
        jint count = (*env)->CallIntMethod(env, stream, read_method, chunk);
        if ((*env)->ExceptionCheck(env)) { valid = 0; break; }
        if (count == -1) break;
        if (count <= 0 || count > 4096 || (size_t)count > 65536 - length) {
            valid = 0; break;
        }
        (*env)->GetByteArrayRegion(env, chunk, 0, count, (jbyte *)result + length);
        length += (size_t)count;
    }
    jmethodID close = method(env, stream, "close", "()V");
    if (close) (*env)->CallVoidMethod(env, stream, close);
    if (chunk) (*env)->DeleteLocalRef(env, chunk);
    if (stream) (*env)->DeleteLocalRef(env, stream);
    if (assets) (*env)->DeleteLocalRef(env, assets);
    if (path) (*env)->DeleteLocalRef(env, path);
    if (!valid) { free(result); return NULL; }
    return result;
}

static void bootstrap_port(JNIEnv *env, jobject view, jstring url)
{
    if (active_port || !trusted_url(env, url) || !current_document(env, view)) return;
    unsigned char random[16];
    if (!entropy(NULL, random, sizeof(random))) return;
    for (size_t i = 0; i < sizeof(random); ++i)
        snprintf(bootstrap + i * 2, 3, "%02x", random[i]);
    char *source = asset(env, "bridge.js");
    if (!source) { report("bootstrap:asset_failure"); return; }
    char *marker = strstr(source, "__CGW_BOOTSTRAP__");
    if (!marker) { free(source); report("bootstrap:marker_missing"); return; }
    size_t old_length = strlen(source);
    size_t prefix = (size_t)(marker - source);
    char *expanded = malloc(old_length + 33);
    if (!expanded) { free(source); return; }
    memcpy(expanded, source, prefix);
    memcpy(expanded + prefix, bootstrap, 32);
    strcpy(expanded + prefix + 32, marker + strlen("__CGW_BOOTSTRAP__"));
    free(source);
    jmethodID evaluate = method(env, view, "evaluateJavascript",
                                "(Ljava/lang/String;Landroid/webkit/ValueCallback;)V");
    jstring script = (*env)->NewStringUTF(env, expanded);
    free(expanded);
    if (!evaluate || !script) return;
    (*env)->CallVoidMethod(env, view, evaluate, script, NULL);
    (*env)->DeleteLocalRef(env, script);
    jmethodID create = method(env, view, "createWebMessageChannel", "()[Landroid/webkit/WebMessagePort;");
    if (!create) return;
    jobjectArray ports = (*env)->CallObjectMethod(env, view, create);
    if (!ports || (*env)->GetArrayLength(env, ports) != 2) return;
    jobject local = (*env)->GetObjectArrayElement(env, ports, 0);
    jobject remote = (*env)->GetObjectArrayElement(env, ports, 1);
    jobject callback = construct(env, CALLBACK);
    jmethodID set = method(env, local, "setWebMessageCallback",
                           "(Landroid/webkit/WebMessagePort$WebMessageCallback;)V");
    if (!set || !callback) return;
    (*env)->CallVoidMethod(env, local, set, callback);
    active_port = (*env)->NewGlobalRef(env, local);
    jclass port_class = (*env)->FindClass(env, "android/webkit/WebMessagePort");
    jobjectArray transferred = (*env)->NewObjectArray(env, 1, port_class, remote);
    jclass message_class = (*env)->FindClass(env, "android/webkit/WebMessage");
    jmethodID init = message_class ? (*env)->GetMethodID(env, message_class, "<init>",
        "(Ljava/lang/String;[Landroid/webkit/WebMessagePort;)V") : NULL;
    jstring nonce = (*env)->NewStringUTF(env, bootstrap);
    jobject message = init ? (*env)->NewObject(env, message_class, init, nonce, transferred) : NULL;
    jclass uri_class = (*env)->FindClass(env, "android/net/Uri");
    jmethodID parse = uri_class ? (*env)->GetStaticMethodID(env, uri_class, "parse",
        "(Ljava/lang/String;)Landroid/net/Uri;") : NULL;
    jstring origin = (*env)->NewStringUTF(env, "https://chatgpt.com");
    jobject uri = parse ? (*env)->CallStaticObjectMethod(env, uri_class, parse, origin) : NULL;
    jmethodID send = method(env, view, "postWebMessage",
                            "(Landroid/webkit/WebMessage;Landroid/net/Uri;)V");
    if (!message || !uri || !send || (*env)->ExceptionCheck(env)) { revoke(env); return; }
    if (cgw_webview_bridge_document_committed(bridge, "https://chatgpt.com", 1) != CGW_WEBVIEW_OK) {
        revoke(env); return;
    }
    (*env)->CallVoidMethod(env, view, send, message, uri);
    report("bootstrap:port_transferred_to_exact_origin");
    /* All locals created in a native callback are released on callback return. */
}

static void on_message(JNIEnv *env, jobject self, jobject port, jobject message)
{
    (void)self;
    if (!active_port || !(*env)->IsSameObject(env, active_port, port) ||
        !current_document(env, webview)) { report("message:stale_port_rejected"); return; }
    jmethodID get = method(env, message, "getData", "()Ljava/lang/String;");
    if (!get) return;
    jstring value = (*env)->CallObjectMethod(env, message, get);
    if (!value || (*env)->GetStringLength(env, value) > CGW_WEBVIEW_MESSAGE_CAPACITY) {
        report("message:oversize_rejected");
        if (request_waiting) { request_waiting = 0; request_result = CGW_WEBVIEW_RESPONSE_TOO_LARGE; pthread_cond_broadcast(&platform_changed); }
        return;
    }
    const char *wire = (*env)->GetStringUTFChars(env, value, NULL);
    if (!wire) return;
    char expected[64];
    snprintf(expected, sizeof(expected), "CGW1;ready;%s", bootstrap);
    if (!port_verified && strcmp(wire, expected) == 0) {
        if (cgw_webview_bridge_port_ready(bridge) == CGW_WEBVIEW_OK) {
            port_verified = 1;
            report("port:ready");
            if (!blocked_main_page) show_status(env, "Ready - tap Check session");
#ifdef CGW_WEBVIEW_SYNTHETIC
            if (atomic_load(&fixture) != 0 && atomic_load(&fixture) < 13) probe(env);
#endif
        }
    } else if (port_verified) {
        cgw_webview_result result = cgw_webview_bridge_receive(bridge, wire, strlen(wire));
        cgw_webview_observation observation;
        cgw_webview_bridge_observation(bridge, &observation);
        if (request_waiting) {
            if (result != CGW_WEBVIEW_OK || observation.complete) {
                request_result = result; request_waiting = 0;
                pthread_cond_broadcast(&platform_changed);
            }
            (*env)->ReleaseStringUTFChars(env, value, wire);
            return;
        }
        report(cgw_webview_result_name(result));
        if (result != CGW_WEBVIEW_OK && result != CGW_WEBVIEW_HTTP_FAILURE)
            show_status(env, "Session check rejected - tap Check session to retry");
        if (result == CGW_WEBVIEW_HTTP_FAILURE) {
            char status[32];
            snprintf(status, sizeof(status), "probe:http:%u", observation.http_status);
            report(status);
            offer_sign_in(env, 1);
            show_status(env, observation.http_status == 401 || observation.http_status == 403
                                ? "Sign in on the page, then check session"
                                : "Session check failed - tap Check session to retry");
        }
        if (observation.complete) {
            report("probe:complete");
            int accounts_ready = accept_accounts(env);
            if (accounts_ready) blocked_main_page = 0;
            offer_sign_in(env, !accounts_ready);
            show_status(env, accounts_ready
              ? "Session verified - select a workspace, then Capture"
              : "Session checked; account inventory is unavailable - capture refused");
#ifdef CGW_WEBVIEW_SYNTHETIC
            if (accounts_ready && atomic_load(&fixture) >= 9 && atomic_load(&fixture) < 13) archive_start(env, 0);
#endif
        }
    } else report("message:bootstrap_rejected");
    (*env)->ReleaseStringUTFChars(env, value, wire);
}

static void explain_blocked_page(JNIEnv *env, cgw_destination destination)
{
    blocked_main_page = 1;
    report("navigation:external_or_federated_refused");
    if (destination == CGW_PROVIDER_LOGIN) {
        report("navigation:provider_login_blocked");
        show_status(env, "Provider login cannot open here. Use your ChatGPT email if enabled.");
    } else {
        show_status(env, "Redirect blocked. Reopen ChatGPT sign-in below.");
    }
    offer_sign_in(env, 1);
}

static void on_started(JNIEnv *env, jobject self, jobject view, jstring url, jobject icon)
{
    (void)self; (void)icon;
    if (!webview || !(*env)->IsSameObject(env, webview, view)) return;
    revoke(env);
    report("navigation:revoked");
    cgw_destination destination = page_destination(env, url);
    if (!navigation_allowed(destination, 1)) {
        jmethodID stop = method(env, view, "stopLoading", "()V");
        if (stop) (*env)->CallVoidMethod(env, view, stop);
        explain_blocked_page(env, destination);
        return;
    }
    /* A script can request an external redirect before Android delivers
     * onPageStarted for the original document. Keep that refusal actionable. */
    if (blocked_main_page && destination == CGW_CHATGPT_PAGE) {
        offer_sign_in(env, 1);
        return;
    }
    blocked_main_page = 0;
    offer_sign_in(env, destination == CGW_CHATGPT_PAGE);
    if (destination == CGW_FIRST_PARTY_LOGIN) {
        report("navigation:first_party_login");
        show_status(env, "Sign in with OpenAI. Check session when you return to ChatGPT.");
    } else {
        show_status(env, "Page loading - session check not ready");
    }
}

static void on_committed(JNIEnv *env, jobject self, jobject view, jstring url)
{
    (void)self;
    bootstrap_port(env, view, url);
}

static jboolean override_url(JNIEnv *env, jobject self, jobject view, jobject request)
{
    (void)self;
    if (!webview || !(*env)->IsSameObject(env, webview, view)) return JNI_TRUE;
    jmethodID is_main = method(env, request, "isForMainFrame", "()Z");
    if (!is_main) return JNI_TRUE;
    jboolean main_frame = (*env)->CallBooleanMethod(env, request, is_main);
    if ((*env)->ExceptionCheck(env)) return JNI_TRUE;
    jmethodID get = method(env, request, "getUrl", "()Landroid/net/Uri;");
    jobject uri = get ? (*env)->CallObjectMethod(env, request, get) : NULL;
    jmethodID to_string = method(env, uri, "toString", "()Ljava/lang/String;");
    jstring url = to_string ? (*env)->CallObjectMethod(env, uri, to_string) : NULL;
    cgw_destination destination = page_destination(env, url);
    if (navigation_allowed(destination, main_frame)) {
        if (main_frame) blocked_main_page = 0;
        return JNI_FALSE;
    }
    /* A child navigation must never replace the main page's sign-in status. */
    if (main_frame) explain_blocked_page(env, destination);
    return JNI_TRUE;
}

static void ssl_error(JNIEnv *env, jobject self, jobject view, jobject handler, jobject error)
{
    (void)self; (void)view; (void)error;
    revoke(env);
    jmethodID cancel = method(env, handler, "cancel", "()V");
    if (cancel) (*env)->CallVoidMethod(env, handler, cancel);
    report("tls:rejected");
}

static jobject intercept(JNIEnv *env, jobject self, jobject view, jobject request)
{
#ifdef CGW_WEBVIEW_SYNTHETIC
    (void)self; (void)view;
    /* Test-only transport: intercept EVERY request, so the emulator fixture
     * cannot contact ChatGPT or a login provider. This branch is absent from
     * the production binary and uses no real account/session. */
    jmethodID get = method(env, request, "getUrl", "()Landroid/net/Uri;");
    jobject uri = get ? (*env)->CallObjectMethod(env, request, get) : NULL;
    jmethodID string = method(env, uri, "toString", "()Ljava/lang/String;");
    jstring value = string ? (*env)->CallObjectMethod(env, uri, string) : NULL;
    const char *url = value ? (*env)->GetStringUTFChars(env, value, NULL) : NULL;
    const char *body = "{}";
    const char *mime = "application/json";
    int status = 200;
    int mode = atomic_load(&fixture);
    if (url && strcmp(url, "https://chatgpt.com/e1-fixture") == 0) {
        mime = "text/html";
        body = "<!doctype html><meta charset=utf-8><title>E1 synthetic sign-in</title>"
               "<h1>Synthetic fixture only</h1><p>No live account or network</p>";
        if (mode == 5) body =
            "<!doctype html><title>E1 interruption fixture</title><script>"
            "const originalFetch=fetch;window.fetch=(path,opts)=>path.startsWith('/backend-api/')?"
            "new Promise(resolve=>setTimeout(()=>resolve(originalFetch(path,opts)),10000)):originalFetch(path,opts);"
            "addEventListener('message',e=>{if(e.ports.length===1)setTimeout(()=>"
            "location.href='/e1-interrupted',1000)});</script>";
        if (mode == 6) body =
            "<!doctype html><title>E1 origin fixture</title>"
            "<script>addEventListener('message',e=>{if(e.ports.length===1)setTimeout(()=>"
            "location.href='https://evil.example/',1000)});</script>";
        if (mode == 7) body =
            "<!doctype html><title>E1 oversize message fixture</title><script>"
            "addEventListener('message',e=>{if(e.ports.length===1)setTimeout(()=>"
            "e.ports[0].postMessage('x'.repeat(16385)),300)});</script>";
        if (mode == 8) body =
            "<!doctype html><title>E1 forged message fixture</title><script>"
            "const originalFetch=fetch;window.fetch=(path,opts)=>path.startsWith('/backend-api/')?"
            "new Promise(resolve=>setTimeout(()=>resolve(originalFetch(path,opts)),2000)):originalFetch(path,opts);"
            "addEventListener('message',e=>{if(e.ports.length===1)setTimeout(()=>"
            "e.ports[0].postMessage('CGW1;reply;00000000000000000000000000000000;999;200;0;1;eA'),300)});</script>";
        if (mode == 11) body =
            "<!doctype html><title>Synthetic interrupted capture</title><script>"
            "const originalFetch=fetch;window.fetch=(path,opts)=>path.startsWith('/backend-api/conversation/')?"
            "new Promise(resolve=>setTimeout(()=>resolve(originalFetch(path,opts)),10000)):originalFetch(path,opts);</script>";
        if (mode == 13) body =
            "<!doctype html><title>Blocked provider</title><script>"
            "location.replace('https://accounts.google.com/synthetic');</script>";
        if (mode == 14) body =
            "<!doctype html><title>External provider after load</title><script>"
            "addEventListener('message',e=>{if(e.ports.length===1)setTimeout(()=>"
            "location.href='https://accounts.google.com/synthetic',500)});</script>";
    } else if ((mode == 13 || mode == 14) && url && !strcmp(url, CGW_SIGN_IN_PAGE)) {
        mime = "text/html";
        body = "<!doctype html><title>Reopen sign-in</title><script>"
               "addEventListener('load',()=>setTimeout(()=>"
               "location.href='https://setup.auth.openai.com/synthetic',250));</script>";
    } else if ((mode == 13 || mode == 14) && url && !strcmp(url, "https://setup.auth.openai.com/synthetic")) {
        mime = "text/html";
        body = "<!doctype html><title>First-party login</title>"
               "<script>addEventListener('message',e=>{"
               "if(e.origin==='https://challenges.cloudflare.com' && e.data==='loaded')"
               "location.replace('https://chatgpt.com/synthetic-return')});</script>"
               "<iframe src='https://challenges.cloudflare.com/synthetic'></iframe>";
    } else if ((mode == 13 || mode == 14) && url && !strcmp(url, "https://challenges.cloudflare.com/synthetic")) {
        mime = "text/html";
        body = "<!doctype html><script>parent.postMessage('loaded','https://setup.auth.openai.com')</script>";
    } else if ((mode == 13 || mode == 14) && url && !strcmp(url, "https://chatgpt.com/synthetic-return")) {
        report("navigation:fixture_returned");
        mime = "text/html";
        body = "<!doctype html><title>Returned to ChatGPT</title>";
    } else if (url && strcmp(url, "https://chatgpt.com/api/auth/session") == 0) {
        body = mode == 1 ? "{}" : "{\"accessToken\":\"e1-synthetic-token\"}";
    } else if (url && strstr(url, "https://chatgpt.com/backend-api/") == url) {
        body = "{\"accounts\":[],\"accessToken\":\"must-not-cross\"}";
        if (mode == 0 || mode >= 9) body = "{\"accounts\":{\"synthetic\":{\"account\":{\"account_id\":\"synthetic_workspace\",\"account_name\":\"Synthetic λ workspace\",\"account_plan\":\"plus\"}}}}";
        if (mode >= 11) body = "{\"accounts\":{\"synthetic\":{\"account\":{\"account_id\":\"synthetic_interrupted_workspace\",\"account_name\":\"Interrupted fixture\"}}}}";
        if (mode >= 9 && strstr(url, "/backend-api/conversations?")) {
            const char *offset = strstr(url, "offset=");
            int populated = offset && strtoull(offset + 7, NULL, 10) == 0 && !strstr(url, "is_archived=true");
            body = populated ? "{\"offset\":0,\"limit\":100,\"total\":1,\"items\":[{\"id\":\"conversation-1\"}]}"
                 : strstr(url, "is_archived=true") ? "{\"offset\":0,\"limit\":100,\"total\":0,\"items\":[]}"
                 : "{\"offset\":1,\"limit\":100,\"total\":1,\"items\":[]}";
        }
        if (mode >= 9 && strstr(url, "/backend-api/conversation/conversation-1")) body =
            "{\"id\":\"conversation-1\",\"current_node\":\"reply\",\"future_field\":{\"retained\":true},\"mapping\":{"
            "\"root\":{\"id\":\"root\",\"parent\":null,\"children\":[\"reply\"],\"message\":null},"
            "\"reply\":{\"id\":\"reply\",\"parent\":\"root\",\"children\":[],\"message\":{\"id\":\"message-1\",\"author\":{\"role\":\"assistant\"},\"content\":{\"content_type\":\"text\",\"parts\":[\"Synthetic Android capture\"]}}}}}";
        if (mode == 2) status = 401;
        if (mode == 4) { mime = "text/html"; body = "schema drift"; }
    } else { status = 403; }
    if (url) (*env)->ReleaseStringUTFChars(env, value, url);
    size_t length = strlen(body);
    int oversized = mode == 3 && strcmp(mime, "application/json") == 0 &&
                    strcmp(body, "{\"accounts\":[],\"accessToken\":\"must-not-cross\"}") == 0;
    if (oversized) length = 5000001;
    jbyteArray bytes = (*env)->NewByteArray(env, (jsize)length);
    if (!bytes) return NULL;
    if (!oversized) (*env)->SetByteArrayRegion(env, bytes, 0, (jsize)length, (const jbyte *)body);
    jclass input_class = (*env)->FindClass(env, "java/io/ByteArrayInputStream");
    jmethodID input_init = input_class ? (*env)->GetMethodID(env, input_class, "<init>", "([B)V") : NULL;
    jobject input = input_init ? (*env)->NewObject(env, input_class, input_init, bytes) : NULL;
    jclass response_class = (*env)->FindClass(env, "android/webkit/WebResourceResponse");
    jmethodID response_init = response_class ? (*env)->GetMethodID(env, response_class, "<init>",
        "(Ljava/lang/String;Ljava/lang/String;ILjava/lang/String;Ljava/util/Map;Ljava/io/InputStream;)V") : NULL;
    jstring type = (*env)->NewStringUTF(env, mime);
    jstring encoding = (*env)->NewStringUTF(env, "UTF-8");
    jstring reason = (*env)->NewStringUTF(env, status == 200 ? "OK" : "Synthetic refusal");
    if (!response_init || !input || !type || !encoding || !reason) return NULL;
    return (*env)->NewObject(env, response_class, response_init, type, encoding, status, reason, NULL, input);
#else
    (void)env; (void)self; (void)view; (void)request;
    return NULL; /* No network substitution in the production build. */
#endif
}

/* Never reuse an intercepted URL, forward a provider request or discard an
 * existing capture. Only an explicit tap loads the fixed first-party page. */
static void open_sign_in(JNIEnv *env)
{
    if (!webview || cgw_reader_active()) return;
    pthread_mutex_lock(&platform_mutex);
    if (capture_running) {
        pthread_mutex_unlock(&platform_mutex);
        show_status(env, "Finish the archive operation before signing in");
        return;
    }
    blocked_main_page = 0;
    revoke(env);
    pthread_mutex_unlock(&platform_mutex);
    jmethodID load = method(env, webview, "loadUrl", "(Ljava/lang/String;)V");
    jstring target = load ? (*env)->NewStringUTF(env, CGW_SIGN_IN_PAGE) : NULL;
    if (target) {
        report("navigation:open_sign_in");
        (*env)->CallVoidMethod(env, webview, load, target);
        (*env)->DeleteLocalRef(env, target);
    }
}

static jboolean create_menu(JNIEnv *env, jobject self, jobject menu)
{
    (void)self;
    if (cgw_reader_active()) return JNI_FALSE;
    jmethodID add = method(env, menu, "add", "(IIILjava/lang/CharSequence;)Landroid/view/MenuItem;");
    jstring title = (*env)->NewStringUTF(env, "Check session");
    if (!add || !title) return JNI_FALSE;
    jobject item = (*env)->CallObjectMethod(env, menu, add, 0, 1, 0, title);
    jmethodID show = method(env, item, "setShowAsAction", "(I)V");
    if (show) (*env)->CallVoidMethod(env, item, show, 6); /* ALWAYS | WITH_TEXT */
    jstring sign_in = (*env)->NewStringUTF(env, "Open ChatGPT sign-in");
    if (sign_in) (*env)->CallObjectMethod(env, menu, add, 0, 9, 0, sign_in);
    const char *actions[] = { "Capture / resume", "Pause / continue", "Cancel capture", "Validate saved archive", "Copy archive to folder", "Read saved conversations", "Save last captured workspace as JSON" };
    for (unsigned i = 0; i < sizeof(actions) / sizeof(actions[0]); ++i) {
        jstring label = (*env)->NewStringUTF(env, actions[i]);
        (*env)->CallObjectMethod(env, menu, add, 0, (jint)i + 2, (jint)i + 1, label);
        (*env)->DeleteLocalRef(env, label);
    }
    return JNI_TRUE;
}

static jboolean select_menu(JNIEnv *env, jint id)
{
    if (id == 1) { probe(env); return JNI_TRUE; }
    if (id == 2) { archive_start(env, 0); return JNI_TRUE; }
    if (id == 3) {
        if (capture_running && worker_action == 0) {
            capture_paused = !capture_paused; pthread_cond_broadcast(&platform_changed);
            show_status(env, capture_paused ? "Pause requested - current request may finish" : "Capture continuing");
        }
        return JNI_TRUE;
    }
    if (id == 4) {
        capture_stopped = 1; capture_paused = 0; pthread_cond_broadcast(&platform_changed);
        show_status(env, "Cancellation requested - saved evidence is retained"); return JNI_TRUE;
    }
    if (id == 5) { archive_start(env, 2); return JNI_TRUE; }
    if (id == 6 || id == 8) { archive_choose_destination(env, id == 8); return JNI_TRUE; }
    if (id == 7) {
        if (capture_running) show_status(env, "Finish the archive operation before reading saved content");
        else if (!cgw_reader_open(env, activity, archive_root, selected_workspace, android_bounds()))
            show_status(env, "Saved archive reader unavailable");
        else remember_entry(env, activity, "org.isomorphisms.chatgptexporter.READ_SAVED");
        return JNI_TRUE;
    }
    return JNI_FALSE;
}

static void on_back(JNIEnv *env, jobject self)
{
    if (cgw_reader_active()) { reader_close(env); return; }
    jmethodID can = method(env, webview, "canGoBack", "()Z");
    if (can && (*env)->CallBooleanMethod(env, webview, can)) {
        blocked_main_page = 0;
        revoke(env);
        jmethodID go = method(env, webview, "goBack", "()V");
        if (go) (*env)->CallVoidMethod(env, webview, go);
    } else {
        jmethodID finish = method(env, self, "finish", "()V");
        if (finish) (*env)->CallVoidMethod(env, self, finish);
    }
}


/* Native controls remain outside the web page and its sidebar. The toolbar
 * routes its always-visible action through the existing Activity menu callback. */
static jobject context_view(JNIEnv *env, const char *name)
{
    jclass cls = (*env)->FindClass(env, name);
    jmethodID init = cls ? (*env)->GetMethodID(env, cls, "<init>", "(Landroid/content/Context;)V") : NULL;
    return init ? (*env)->NewObject(env, cls, init, activity) : NULL;
}

static int install_controls(JNIEnv *env, jobject view)
{
    jobject column = context_view(env, "android/widget/LinearLayout");
    jobject toolbar = context_view(env, "android/widget/Toolbar");
    jobject status = context_view(env, "android/widget/TextView");
    jobject recovery = context_view(env, "android/widget/Button");
    if (!recovery) return 0;
    jmethodID label = method(env, recovery, "setText", "(Ljava/lang/CharSequence;)V");
    jmethodID listen = method(env, recovery, "setOnClickListener", "(Landroid/view/View$OnClickListener;)V");
    jstring title = (*env)->NewStringUTF(env, "Open ChatGPT sign-in");
    if (!label || !listen || !title) return 0;
    (*env)->CallVoidMethod(env, recovery, label, title);
    (*env)->CallVoidMethod(env, recovery, listen, activity);
    sign_in_button = (*env)->NewGlobalRef(env, recovery);
    if (!sign_in_button) return 0;
    offer_sign_in(env, 1);
    jobject selection = context_view(env, "android/widget/Spinner");
    if (!column || !toolbar || !status || !selection) return 0;
    jmethodID orientation = method(env, column, "setOrientation", "(I)V");
    jmethodID add = method(env, column, "addView", "(Landroid/view/View;Landroid/view/ViewGroup$LayoutParams;)V");
    jmethodID actionbar = method(env, activity, "setActionBar", "(Landroid/widget/Toolbar;)V");
    jmethodID content = method(env, activity, "setContentView", "(Landroid/view/View;)V");
    jclass params_class = (*env)->FindClass(env, "android/widget/LinearLayout$LayoutParams");
    jmethodID params = params_class ? (*env)->GetMethodID(env, params_class, "<init>", "(IIF)V") : NULL;
    if (!orientation || !add || !actionbar || !content || !params) return 0;
    (*env)->CallVoidMethod(env, column, orientation, 1);
    jobject wrap = (*env)->NewObject(env, params_class, params, -1, -2, 0.0f);
    jobject status_wrap = (*env)->NewObject(env, params_class, params, -1, -2, 0.0f);
    jobject fill = (*env)->NewObject(env, params_class, params, -1, 0, 1.0f);
    if (!wrap || !status_wrap || !fill) return 0;
    (*env)->CallVoidMethod(env, column, add, toolbar, wrap);
    (*env)->CallVoidMethod(env, column, add, status, status_wrap);
    (*env)->CallVoidMethod(env, column, add, recovery, wrap);
    (*env)->CallVoidMethod(env, column, add, selection, status_wrap);
    (*env)->CallVoidMethod(env, column, add, view, fill);
    (*env)->CallVoidMethod(env, activity, content, column);
    (*env)->CallVoidMethod(env, activity, actionbar, toolbar);
    jmethodID get_bar = method(env, activity, "getActionBar", "()Landroid/app/ActionBar;");
    jobject bar = get_bar ? (*env)->CallObjectMethod(env, activity, get_bar) : NULL;
    jmethodID title_visible = method(env, bar, "setDisplayShowTitleEnabled", "(Z)V");
    if (title_visible) (*env)->CallVoidMethod(env, bar, title_visible, JNI_FALSE);
    status_view = (*env)->NewGlobalRef(env, status);
    workspace_view = (*env)->NewGlobalRef(env, selection);
    capture_root = (*env)->NewGlobalRef(env, column);
    show_status(env, "Page loading - session check not ready");
    return !(*env)->ExceptionCheck(env);
}

static void on_create(JNIEnv *env, jobject self, jobject bundle)
{
    jclass base = (*env)->FindClass(env, "android/app/Activity");
    jmethodID super = base ? (*env)->GetMethodID(env, base, "onCreate", "(Landroid/os/Bundle;)V") : NULL;
    if (!super) return;
    (*env)->CallNonvirtualVoidMethod(env, self, base, super, bundle);
    if ((*env)->ExceptionCheck(env)) return;
    if (activity) { report("lifecycle:duplicate_activity_refused"); return; }
    blocked_main_page = 0;
    activity = (*env)->NewGlobalRef(env, self);
    jmethodID get_intent_action = method(env, self, "getIntent", "()Landroid/content/Intent;");
    jobject entry = get_intent_action ? (*env)->CallObjectMethod(env, self, get_intent_action) : NULL;
    int read_saved = read_saved_entry(env, entry);
    if (read_saved) {
        /* The read-only entry restores only existing private archive selection.
         * It constructs neither WebView nor bridge, and cannot acquire/send. */
        if (!archive_initialize(env) || !cgw_reader_open(env, self, archive_root, selected_workspace, android_bounds())) {
            report("reader:entry_unavailable");
            if (!(*env)->ExceptionCheck(env)) cgw_reader_unavailable(env, self);
        }
        return;
    }
    cgw_webview_bridge_config config = { .entropy = entropy, .response_cap_bytes = 5000000 };
    bridge = cgw_webview_bridge_open(&config);
    if (!bridge) return;
    jclass cls = (*env)->FindClass(env, "android/webkit/WebView");
    jmethodID init = cls ? (*env)->GetMethodID(env, cls, "<init>", "(Landroid/content/Context;)V") : NULL;
    jobject view = init ? (*env)->NewObject(env, cls, init, self) : NULL;
    if (!view) return;
    webview = (*env)->NewGlobalRef(env, view);
    jmethodID get_settings = method(env, view, "getSettings", "()Landroid/webkit/WebSettings;");
    jobject settings = get_settings ? (*env)->CallObjectMethod(env, view, get_settings) : NULL;
    const char *booleans[] = {"setJavaScriptEnabled", "setDomStorageEnabled", "setAllowFileAccess",
                              "setAllowContentAccess", "setJavaScriptCanOpenWindowsAutomatically",
                              "setSupportMultipleWindows", "setSafeBrowsingEnabled"};
    const jboolean values[] = {JNI_TRUE, JNI_TRUE, JNI_FALSE, JNI_FALSE, JNI_FALSE, JNI_FALSE, JNI_TRUE};
    for (size_t i = 0; i < sizeof(values)/sizeof(values[0]); ++i) {
        jmethodID set = method(env, settings, booleans[i], "(Z)V");
        if (!set) return;
        (*env)->CallVoidMethod(env, settings, set, values[i]);
    }
    jmethodID mixed = method(env, settings, "setMixedContentMode", "(I)V");
    if (!mixed) return;
    (*env)->CallVoidMethod(env, settings, mixed, 1); /* MIXED_CONTENT_NEVER_ALLOW */
    jobject client = construct(env, CLIENT);
    jmethodID set_client = method(env, view, "setWebViewClient", "(Landroid/webkit/WebViewClient;)V");
    jmethodID content = method(env, self, "setContentView", "(Landroid/view/View;)V");
    jmethodID load = method(env, view, "loadUrl", "(Ljava/lang/String;)V");
    if (!client || !set_client || !content || !load) return;
    (*env)->CallVoidMethod(env, view, set_client, client);
    if (!install_controls(env, view)) return;
    if (!archive_initialize(env)) { show_status(env, "Private archive storage or Android dispatch unavailable"); return; }
#ifdef CGW_WEBVIEW_SYNTHETIC
    jmethodID get_intent = method(env, self, "getIntent", "()Landroid/content/Intent;");
    jobject intent = get_intent ? (*env)->CallObjectMethod(env, self, get_intent) : NULL;
    jmethodID extra = method(env, intent, "getIntExtra", "(Ljava/lang/String;I)I");
    jstring key = (*env)->NewStringUTF(env, "fixture");
    atomic_store(&fixture, extra ? (*env)->CallIntMethod(env, intent, extra, key, 0) : 0);
    jstring url = (*env)->NewStringUTF(env, "https://chatgpt.com/e1-fixture");
#else
    jstring url = (*env)->NewStringUTF(env, "https://chatgpt.com/");
#endif
    (*env)->CallVoidMethod(env, view, load, url);
    if (!(*env)->ExceptionCheck(env)) report("shell:interactive_sign_in_ready");
}

static void on_new_intent(JNIEnv *env, jobject self, jobject intent)
{
    jclass base = (*env)->FindClass(env, "android/app/Activity");
    jmethodID super = base ? (*env)->GetMethodID(env, base, "onNewIntent", "(Landroid/content/Intent;)V") : NULL;
    if (!super) return;
    (*env)->CallNonvirtualVoidMethod(env, self, base, super, intent);
    if ((*env)->ExceptionCheck(env) || !read_saved_entry(env, intent)) return;
    if (!cgw_reader_active()) {
        if (capture_running) { show_status(env, "Finish the archive operation before reading saved content"); return; }
        if (!cgw_reader_open(env, self, archive_root, selected_workspace, android_bounds())) {
            show_status(env, "Saved archive reader unavailable"); return;
        }
    }
    /* singleTask delivers a hot import as onNewIntent, not onCreate. Retain
     * its read-only entry for recreation; do not create/reload acquisition. */
    jmethodID set = method(env, self, "setIntent", "(Landroid/content/Intent;)V");
    if (set) (*env)->CallVoidMethod(env, self, set, intent);
}

static void on_destroy(JNIEnv *env, jobject self)
{
    if (activity && (*env)->IsSameObject(env, activity, self)) {
        cgw_reader_close(env);
        revoke(env);
        if (webview) {
            jclass layout = (*env)->FindClass(env, "android/widget/FrameLayout");
            jmethodID init = layout ? (*env)->GetMethodID(env, layout, "<init>", "(Landroid/content/Context;)V") : NULL;
            jobject empty = init ? (*env)->NewObject(env, layout, init, self) : NULL;
            jmethodID content = method(env, self, "setContentView", "(Landroid/view/View;)V");
            if (empty && content) (*env)->CallVoidMethod(env, self, content, empty);
            jmethodID destroy = method(env, webview, "destroy", "()V");
            if (destroy) (*env)->CallVoidMethod(env, webview, destroy);
            (*env)->DeleteGlobalRef(env, webview); webview = NULL;
        }
        if (sign_in_button) { (*env)->DeleteGlobalRef(env, sign_in_button); sign_in_button = NULL; }
        if (status_view) { (*env)->DeleteGlobalRef(env, status_view); status_view = NULL; }
        if (workspace_view) { (*env)->DeleteGlobalRef(env, workspace_view); workspace_view = NULL; }
        if (capture_root) { (*env)->DeleteGlobalRef(env, capture_root); capture_root = NULL; }
        if (ui_task) { (*env)->DeleteGlobalRef(env, ui_task); ui_task = NULL; }
        if (ui_handler) { (*env)->DeleteGlobalRef(env, ui_handler); ui_handler = NULL; }
        if (export_uri) { (*env)->DeleteGlobalRef(env, export_uri); export_uri = NULL; }
        cgw_webview_bridge_close(bridge); bridge = NULL;
        (*env)->DeleteGlobalRef(env, activity); activity = NULL;
    }
    jclass base = (*env)->FindClass(env, "android/app/Activity");
    jmethodID super = base ? (*env)->GetMethodID(env, base, "onDestroy", "()V") : NULL;
    if (super) (*env)->CallNonvirtualVoidMethod(env, self, base, super);
}

#include "cgw_capture_android.inc"

static void reader_close(JNIEnv *env)
{
    cgw_reader_close(env);
    if (capture_root) {
        remember_entry(env, activity, "android.intent.action.MAIN");
        jmethodID content = method(env, activity, "setContentView", "(Landroid/view/View;)V");
        if (content) (*env)->CallVoidMethod(env, activity, content, capture_root);
        jmethodID invalidate = method(env, activity, "invalidateOptionsMenu", "()V");
        if (invalidate) (*env)->CallVoidMethod(env, activity, invalidate);
    } else {
        jmethodID finish = method(env, activity, "finish", "()V");
        if (finish) (*env)->CallVoidMethod(env, activity, finish);
    }
}

/* Conventional JNI symbol resolution avoids initializing the other DEX
 * classes recursively while Activity.<clinit> is loading this library. */
JNIEXPORT void JNICALL Java_org_isomorphisms_webview_BridgeActivity_onCreate
(JNIEnv *e, jobject s, jobject b) { on_create(e,s,b); }
JNIEXPORT void JNICALL Java_org_isomorphisms_webview_BridgeActivity_onNewIntent
(JNIEnv *e, jobject s, jobject i) { pthread_mutex_lock(&platform_mutex); on_new_intent(e,s,i); pthread_mutex_unlock(&platform_mutex); }
JNIEXPORT void JNICALL Java_org_isomorphisms_webview_BridgeActivity_onDestroy
(JNIEnv *e, jobject s) { archive_shutdown(e); on_destroy(e,s); }
JNIEXPORT void JNICALL Java_org_isomorphisms_webview_BridgeActivity_onBackPressed
(JNIEnv *e, jobject s) { pthread_mutex_lock(&platform_mutex); on_back(e,s); pthread_mutex_unlock(&platform_mutex); }
JNIEXPORT void JNICALL Java_org_isomorphisms_webview_BridgeActivity_onClick
(JNIEnv *e, jobject s, jobject v) {
    if (!activity || !(*e)->IsSameObject(e, s, activity)) return;
    if (sign_in_button && (*e)->IsSameObject(e, v, sign_in_button)) open_sign_in(e);
    else if (cgw_reader_click(e, v) == -1) reader_close(e);
}
JNIEXPORT jboolean JNICALL Java_org_isomorphisms_webview_BridgeActivity_onCreateOptionsMenu
(JNIEnv *e, jobject s, jobject m) { return create_menu(e,s,m); }
JNIEXPORT jboolean JNICALL Java_org_isomorphisms_webview_BridgeActivity_onOptionsItemSelected
(JNIEnv *e, jobject s, jobject m) {
    if (!activity || !(*e)->IsSameObject(e, s, activity) || cgw_reader_active()) return JNI_FALSE;
    jmethodID item_id = method(e, m, "getItemId", "()I");
    jint id = item_id ? (*e)->CallIntMethod(e, m, item_id) : 0;
    if (id == 9) { open_sign_in(e); return JNI_TRUE; }
    pthread_mutex_lock(&platform_mutex);
    jboolean result = select_menu(e, id);
    pthread_mutex_unlock(&platform_mutex);
    return result;
}
JNIEXPORT void JNICALL Java_org_isomorphisms_webview_BridgeClient_onPageStarted
(JNIEnv *e, jobject s, jobject v, jstring u, jobject i) { pthread_mutex_lock(&platform_mutex); on_started(e,s,v,u,i); pthread_mutex_unlock(&platform_mutex); }
JNIEXPORT void JNICALL Java_org_isomorphisms_webview_BridgeClient_onPageCommitVisible
(JNIEnv *e, jobject s, jobject v, jstring u) { pthread_mutex_lock(&platform_mutex); on_committed(e,s,v,u); pthread_mutex_unlock(&platform_mutex); }
JNIEXPORT void JNICALL Java_org_isomorphisms_webview_BridgeClient_onPageFinished
(JNIEnv *e, jobject s, jobject v, jstring u) { pthread_mutex_lock(&platform_mutex); on_committed(e,s,v,u); pthread_mutex_unlock(&platform_mutex); }
JNIEXPORT jboolean JNICALL Java_org_isomorphisms_webview_BridgeClient_shouldOverrideUrlLoading
(JNIEnv *e, jobject s, jobject v, jobject r) { return override_url(e,s,v,r); }
JNIEXPORT void JNICALL Java_org_isomorphisms_webview_BridgeClient_onReceivedSslError
(JNIEnv *e, jobject s, jobject v, jobject h, jobject x) { pthread_mutex_lock(&platform_mutex); ssl_error(e,s,v,h,x); pthread_mutex_unlock(&platform_mutex); }
JNIEXPORT jobject JNICALL Java_org_isomorphisms_webview_BridgeClient_shouldInterceptRequest
(JNIEnv *e, jobject s, jobject v, jobject r) { return intercept(e,s,v,r); }
JNIEXPORT void JNICALL Java_org_isomorphisms_webview_BridgeMessageCallback_onMessage
(JNIEnv *e, jobject s, jobject p, jobject m) { pthread_mutex_lock(&platform_mutex); on_message(e,s,p,m); pthread_mutex_unlock(&platform_mutex); }
JNIEXPORT void JNICALL Java_org_isomorphisms_webview_BridgeUiTask_run
(JNIEnv *e, jobject s) { (void)s; pthread_mutex_lock(&platform_mutex); archive_ui_run(e); pthread_mutex_unlock(&platform_mutex); }
JNIEXPORT void JNICALL Java_org_isomorphisms_webview_BridgeActivity_onActivityResult
(JNIEnv *e, jobject s, jint request, jint result, jobject data) { (void)s; pthread_mutex_lock(&platform_mutex); archive_activity_result(e,request,result,data); pthread_mutex_unlock(&platform_mutex); }
JNIEXPORT jint JNICALL JNI_OnLoad(JavaVM *vm, void *reserved)
{ (void)reserved; java_vm = vm; return JNI_VERSION_1_6; }
