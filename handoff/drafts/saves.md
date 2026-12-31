## What it saves

Measured with the browser tests of two ported apps at an 80 ms round trip. The rules were
learned from some of each app's test files and measured on the others. I/O wait is the time
a page has at least one request under way.

| | against the same port without it | against the stock app | saved per page load |
|---|---|---|---|
| [Keycloak's admin console](../ports/keycloak/README.md#read-ahead) | −KA% | −KB% | KC ms |
| [InvenTree](../ports/inventree/README.md#read-ahead) | −IA% | −IB% | IC ms |

Nearly all of it is saved while a page loads: NN to NN% of the early answers are used in its
first 2 seconds. The backend gets 1% (Keycloak) and 3% (InvenTree) more requests, for reads
that no page asks for in the end.
