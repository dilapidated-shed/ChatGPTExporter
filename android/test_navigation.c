#include "cgw_navigation.h"
#include <assert.h>
#include <stdio.h>

static void expect_navigation(const char *url, cgw_destination expected,
                              int allow_main, int allow_child)
{
    cgw_destination actual = navigation_destination(url);
    assert(actual == expected);
    assert(navigation_allowed(actual, 1) == allow_main);
    assert(navigation_allowed(actual, 0) == allow_child);
}

int main(void)
{
    expect_navigation(CGW_SIGN_IN_PAGE, CGW_CHATGPT_PAGE, 1, 1);
    expect_navigation("https://chatgpt.com", CGW_CHATGPT_PAGE, 1, 1);
    expect_navigation("https://chatgpt.com?x", CGW_CHATGPT_PAGE, 1, 1);
    expect_navigation("https://chatgpt.com/#x", CGW_CHATGPT_PAGE, 1, 1);
    expect_navigation("https://auth.openai.com/log-in", CGW_FIRST_PARTY_LOGIN, 1, 1);
    expect_navigation("https://setup.auth.openai.com/", CGW_FIRST_PARTY_LOGIN, 1, 1);
    expect_navigation("https://auth0.openai.com/", CGW_FIRST_PARTY_LOGIN, 1, 1);
    expect_navigation("https://chat.openai.com/", CGW_FIRST_PARTY_LOGIN, 1, 1);
    expect_navigation("https://challenges.cloudflare.com/frame", CGW_EMBEDDED_VERIFICATION, 0, 1);
    expect_navigation("about:blank", CGW_EMBEDDED_VERIFICATION, 0, 1);
    expect_navigation("about:srcdoc", CGW_EMBEDDED_VERIFICATION, 0, 1);
    expect_navigation("https://accounts.google.com/", CGW_PROVIDER_LOGIN, 0, 0);
    expect_navigation("https://appleid.apple.com/", CGW_PROVIDER_LOGIN, 0, 0);
    expect_navigation("https://login.live.com/", CGW_PROVIDER_LOGIN, 0, 0);
    expect_navigation("https://login.microsoftonline.com/", CGW_PROVIDER_LOGIN, 0, 0);
    const char *invalid[] = {
        NULL, "", "https://", "https://chatgpt.com.evil.example/",
        "https://chatgpt.com@evil.example/", "https://chatgpt.com:444/",
        "http://chatgpt.com", "https://auth.openai.com.evil.example/",
        "https://setup.auth.openai.com@evil.example/",
        "https://challenges.cloudflare.com.evil.example/", "file:///test",
        "intent://example/", "javascript:void(0)", "about:blank#x",
        "https://chatgpt.com\\@evil.example/", "https://chatgpt.com%2f.evil.example/"
    };
    for (size_t index = 0; index < sizeof(invalid) / sizeof(*invalid); ++index)
        expect_navigation(invalid[index], CGW_EXTERNAL_PAGE, 0, 0);
    puts("PASS main and embedded navigation, provider refusal, exact origin");
    return 0;
}
