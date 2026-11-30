/* Exercise the OCI entry points used by TOra's TROTL provider. */
#include <oci.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static OCIError *error;

static void require_status(sword status, const char *operation)
{
    if (status == OCI_SUCCESS)
        return;

    sb4 number = 0;
    OraText message[1024] = { 0 };
    OCIErrorGet(error, 1, NULL, &number, message, sizeof(message), OCI_HTYPE_ERROR);
    fprintf(stderr, "%s returned %d (%d): %s\n", operation, status, number, (char *)message);
    exit(1);
}

static void expect_rows(OCISvcCtx *session, OCIStmt *statement, ub4 expected, sb4 *value)
{
    sword status = OCIStmtExecute(session, statement, error, 0, 0, NULL, NULL, OCI_DEFAULT);
    if (expected == 0 && status == OCI_NO_DATA)
        return;
    require_status(status, "execute");
    status = OCIStmtFetch2(statement, error, 1, OCI_FETCH_NEXT, 0, OCI_DEFAULT);
    if (expected == 0 && status == OCI_NO_DATA)
        return;
    require_status(status, "fetch");
    if (!expected || *value != (sb4)expected) {
        fprintf(stderr, "expected %u, received %d\n", expected, *value);
        exit(1);
    }
}

int main(int argc, char **argv)
{
    if (argc != 2)
        return 2;
    const OraText user[] = "APP";
    const OraText password[] = "test-password";
    const OraText sql[] = "SELECT LEVEL AS N FROM DUAL CONNECT BY LEVEL <= 53 ORDER BY N DESC";
    const OraText empty[] = "SELECT 1 AS N FROM DUAL WHERE 1=0";
    OraText address[100];
    snprintf((char *)address, sizeof(address), "127.0.0.1:%s/ORCLPDB1", argv[1]);

    OCIEnv *env = NULL;
    OCISvcCtx *session = NULL;
    OCIServer *server = NULL;
    OCIStmt *statement = NULL;
    OCIDefine *define = NULL;
    if (OCIEnvCreate(&env, OCI_DEFAULT, NULL, NULL, NULL, NULL, 0, NULL) != OCI_SUCCESS ||
        OCIHandleAlloc(env, (void **)&error, OCI_HTYPE_ERROR, 0, NULL) != OCI_SUCCESS)
        return 2;
    require_status(OCILogon(env, error, &session, user, sizeof(user) - 1, password, sizeof(password) - 1,
                           address, strlen((char *)address)), "login");
    require_status(OCIAttrGet(session, OCI_HTYPE_SVCCTX, &server, NULL, OCI_ATTR_SERVER, error),
                   "server handle");
    OraText banner[512] = { 0 };
    ub4 version = 0;
    require_status(OCIServerRelease(server, error, banner, sizeof(banner), OCI_HTYPE_SERVER, &version),
                   "server release");
    if (strncmp((char *)banner, "Oracle Database 21c", sizeof("Oracle Database 21c") - 1) != 0)
        return 1;
    require_status(OCIHandleAlloc(env, (void **)&statement, OCI_HTYPE_STMT, 0, NULL), "statement");
    for (unsigned iteration = 0; iteration < 2; iteration++) {
        const OraText *query = iteration == 0 ? sql : empty;
        require_status(OCIStmtPrepare(statement, error, query, strlen((const char *)query),
                                      OCI_NTV_SYNTAX, OCI_DEFAULT), "prepare");
        require_status(OCIStmtExecute(session, statement, error, 0, 0, NULL, NULL, OCI_DESCRIBE_ONLY),
                       "describe");
        sb4 value = -1;
        sb2 indicator = 0;
        require_status(OCIDefineByPos(statement, &define, error, 1, &value, sizeof(value),
                                      SQLT_INT, &indicator, NULL, NULL, OCI_DEFAULT), "define");
        expect_rows(session, statement, iteration == 0 ? 53 : 0, &value);
        if (iteration == 0) {
            require_status(OCIStmtFetch2(statement, error, 1, OCI_FETCH_NEXT, 0, OCI_DEFAULT),
                           "next row");
            if (value != 52)
                return 1;
            expect_rows(session, statement, 53, &value);
        }
    }

    puts("OCI server release, describe, execute, re-execute, fetch and empty results verified");
    OCIHandleFree(statement, OCI_HTYPE_STMT);
    OCILogoff(session, error);
    OCIHandleFree(error, OCI_HTYPE_ERROR);
    OCIHandleFree(env, OCI_HTYPE_ENV);
    return 0;
}
