#ifndef CGW_NAVIGATION_H
#define CGW_NAVIGATION_H

#include <string.h>

#define CGW_SIGN_IN_PAGE "https://chatgpt.com/auth/login"

typedef enum {
    CGW_EXTERNAL_PAGE,
    CGW_PROVIDER_LOGIN,
    CGW_EMBEDDED_VERIFICATION,
    CGW_FIRST_PARTY_LOGIN,
    CGW_CHATGPT_PAGE
} cgw_destination;

/* Input comes from WebView. Keep the bridge exclusive to the original exact
 * HTTPS origin. A permitted sign-in destination has no archive privileges. */
static inline int has_exact_origin(const char *url, const char *origin)
{
    size_t length = strlen(origin);
    if (strncmp(url, origin, length) != 0) return 0;
    return url[length] == 0 || url[length] == '/' ||
           url[length] == '?' || url[length] == '#';
}

static inline cgw_destination navigation_destination(const char *url)
{
    if (!url) return CGW_EXTERNAL_PAGE;
    if (has_exact_origin(url, "https://chatgpt.com")) return CGW_CHATGPT_PAGE;
    if (has_exact_origin(url, "https://auth.openai.com") ||
        has_exact_origin(url, "https://setup.auth.openai.com") ||
        has_exact_origin(url, "https://auth0.openai.com") ||
        has_exact_origin(url, "https://chat.openai.com")) return CGW_FIRST_PARTY_LOGIN;
    if (has_exact_origin(url, "https://challenges.cloudflare.com") ||
        !strcmp(url, "about:blank") || !strcmp(url, "about:srcdoc"))
        return CGW_EMBEDDED_VERIFICATION;
    if (has_exact_origin(url, "https://accounts.google.com") ||
        has_exact_origin(url, "https://appleid.apple.com") ||
        has_exact_origin(url, "https://login.live.com") ||
        has_exact_origin(url, "https://login.microsoftonline.com"))
        return CGW_PROVIDER_LOGIN;
    return CGW_EXTERNAL_PAGE;
}

static inline int navigation_allowed(cgw_destination destination, int main_frame)
{
    if (destination == CGW_EMBEDDED_VERIFICATION) return !main_frame;
    return destination == CGW_CHATGPT_PAGE || destination == CGW_FIRST_PARTY_LOGIN;
}
#endif
