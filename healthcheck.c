/*
 * healthcheck - Minimal HTTP healthcheck for Docker containers
 *
 * Opens a loopback connection to localhost, probes GET /health, exits 0 on 2xx.
 * Uses raw HTTP by default. When DD_SERVER_TLS_ENABLED=true it hands the probe
 * to Node (dist/healthcheck.js, an HTTPS GET that accepts the self-signed
 * certificate) so container upgrades stay seamless and the image needs neither
 * a shell nor the openssl CLI to be healthy.
 *
 * The image HEALTHCHECK runs this binary in exec form with no arguments, so it
 * reads the same environment the shell wrapper used to:
 *   - DD_SERVER_ENABLED set to anything but "true" disables the server, so the
 *     check passes without probing.
 *   - The port is argv[1] if given, else DD_SERVER_PORT, else 3000.
 *
 * Usage: healthcheck [port]   (default: DD_SERVER_PORT, else 3000)
 *
 * MIT License - part of the Drydock project
 */

#include <arpa/inet.h>
#include <netinet/in.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

#define DEFAULT_PORT 3000
#define TIMEOUT_SEC 5
#define BUF_SIZE 256

/* Where the image keeps Node and the compiled TLS probe. Overridable at build time. */
#ifndef HEALTHCHECK_NODE_PATH
#define HEALTHCHECK_NODE_PATH "/usr/local/bin/node"
#endif
#ifndef HEALTHCHECK_SCRIPT_PATH
#define HEALTHCHECK_SCRIPT_PATH "/home/node/app/dist/healthcheck.js"
#endif

static int parse_http_status(const char *buf) {
    char *sp = strchr((char *)buf, ' ');
    if (!sp)
        return 0;

    return atoi(sp + 1);
}

static int is_tls_enabled(void) {
    const char *value = getenv("DD_SERVER_TLS_ENABLED");
    return value != NULL && (strcasecmp(value, "true") == 0 || strcmp(value, "1") == 0);
}

/* Same test the shell wrapper ran: set, non-empty and not exactly "true". */
static int is_server_disabled(void) {
    const char *value = getenv("DD_SERVER_ENABLED");
    return value != NULL && value[0] != '\0' && strcmp(value, "true") != 0;
}

/* Digits only, 1-65535. Returns the port, or 0 when the text is not one. */
static int parse_port(const char *text) {
    if (text == NULL || text[0] == '\0')
        return 0;

    long port = 0;
    for (const char *p = text; *p != '\0'; p++) {
        if (*p < '0' || *p > '9')
            return 0;

        port = port * 10 + (*p - '0');
        if (port > 65535)
            return 0;
    }

    return (int)port;
}

static int probe_https(int port) {
    char port_arg[8];
    snprintf(port_arg, sizeof(port_arg), "%d", port);

    char *const argv[] = {
        (char *)HEALTHCHECK_NODE_PATH,
        (char *)HEALTHCHECK_SCRIPT_PATH,
        port_arg,
        NULL,
    };
    execv(HEALTHCHECK_NODE_PATH, argv);

    /* execv only returns on failure. */
    return 1;
}

static int probe_http(int port) {
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0)
        return 1;

    /* Set send/recv timeout */
    struct timeval tv = {.tv_sec = TIMEOUT_SEC, .tv_usec = 0};
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));

    struct sockaddr_in addr = {
        .sin_family = AF_INET,
        .sin_port = htons(port),
        .sin_addr.s_addr = htonl(INADDR_LOOPBACK),
    };

    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        close(fd);
        return 1;
    }

    const char *req = "GET /health HTTP/1.0\r\nHost: localhost\r\n\r\n";
    if (write(fd, req, strlen(req)) < 0) {
        close(fd);
        return 1;
    }

    char buf[BUF_SIZE];
    int n = read(fd, buf, sizeof(buf) - 1);
    close(fd);

    if (n <= 0)
        return 1;

    buf[n] = '\0';
    int status = parse_http_status(buf);
    return (status >= 200 && status <= 299) ? 0 : 1;
}

int main(int argc, char *argv[]) {
    if (is_server_disabled())
        return 0;

    const char *port_text = NULL;
    if (argc > 1) {
        port_text = argv[1];
    } else {
        const char *env_port = getenv("DD_SERVER_PORT");
        if (env_port != NULL && env_port[0] != '\0')
            port_text = env_port;
    }

    int port = DEFAULT_PORT;
    if (port_text != NULL) {
        port = parse_port(port_text);
        if (port == 0)
            return 1;
    }

    if (is_tls_enabled())
        return probe_https(port);

    return probe_http(port);
}
