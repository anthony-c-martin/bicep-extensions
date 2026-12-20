## Authentication

The extension talks to the Azure AI Search data plane. The service and its
credential are configured once per extension declaration:

| Credential | Configuration property |
| --- | --- |
| Microsoft Entra (default) | `useDefaultAzureCredential` |
| Microsoft Entra access token | `accessToken` |
| Admin API key | `apiKey` |

When no credential is supplied, `useDefaultAzureCredential` defaults to `true`,
which picks up environment variables, workload identity, managed identity or an
Azure CLI login — whichever is available. Microsoft Entra authentication requires
[role-based access](https://learn.microsoft.com/azure/search/search-security-enable-roles)
to be enabled on the service, and the caller needs the **Search Service
Contributor** role.

```bicep
extension azureaisearch with {
  serviceName: 'contoso-search'
}
```

Set `endpoint` instead of `serviceName` to target a custom endpoint. For US
Government or China, set `endpointSuffix` to `search.azure.us` or `search.azure.cn`
and configure your credential for that cloud. Use `audience` to override the
Search token audience for a custom hostname. Pass `apiKey` or `accessToken`
through a secure parameter, never a literal.

## Connecting to data and models

Data sources, skills and vectorizers are called by the search service itself,
not by the deployment. Prefer the service's managed identity:

- Use a `ResourceId=<resource id>;` connection string on a `DataSource`,
  optionally with `userAssignedIdentity`.
- Omit `apiKey` on Azure OpenAI skills and vectorizers.

The service identity then needs the relevant data roles on those resources, such
as Storage Blob Data Reader or Cognitive Services OpenAI User.

## Updating indexes

The search service can add fields to an index but can't remove them or change
most attributes of an existing field. Before updating an index, the extension
compares the declaration with the existing index and fails with
`IncompatibleIndexChange` before writing if it detects a conflict. It never
deletes and recreates an index, because that would also delete its documents.

To roll out a schema change, set `indexVersion` to `v2` but leave
`activeIndexVersion` at `v1`. Populate and verify `hotels-v2` directly before
redeploying with `activeIndexVersion` set to `v2`. Keep the old index for rollback.

```bicep
targetScope = 'local'

param indexVersion string = 'v1'
param activeIndexVersion string = 'v1'

extension azureaisearch with {
  serviceName: 'contoso-search'
}

resource index 'Index' = {
  name: 'hotels-${indexVersion}'
  fields: [
    {
      name: 'id'
      type: 'Edm.String'
      key: true
    }
    {
      name: 'description'
      type: 'Edm.String'
      searchable: true
    }
  ]
}

resource alias 'Alias' = {
  name: 'hotels'
  indexes: [
    activeIndexVersion == indexVersion ? index.name : 'hotels-${activeIndexVersion}'
  ]
}
```

## Notes

- This extension manages **data plane** resources. The search service itself is
  still created with the standard `Microsoft.Search/searchServices` Azure
  resource type. The deployment machine needs network access to the service.
- Each resource is identified by `name` within its type and service. Updates
  replace the full definition, so include settings and credentials you want to
  retain. If the ETag changes between read and write, review the current
  definition before retrying. Deleting an index deletes its documents.
- Properties mirror the Search REST API names. Polymorphic objects such as skills
  use a `type` enum in place of `@odata.type`.
- Secrets, including connection strings and API keys, are sent to the service
  but never returned in deployment outputs.
