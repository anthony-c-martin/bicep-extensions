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

Set `endpoint` instead of `serviceName` to target a custom endpoint, or
`endpointSuffix` for a sovereign cloud. If you must use `apiKey`, pass it from a
secure parameter rather than a literal.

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
`IncompatibleIndexChange` without sending anything to the service. It never
deletes and recreates an index, because that would also delete its documents.

To roll out an incompatible schema change, version the index name and point an
`Alias` at it:

```bicep
targetScope = 'local'

param indexVersion string = 'v1'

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
    index.name
  ]
}
```

## Notes

- This extension manages **data plane** resources. The search service itself is
  still created with the standard `Microsoft.Search/searchServices` Azure
  resource type.
- Properties mirror the Search REST API names. Polymorphic objects such as skills
  use a `type` enum in place of `@odata.type`.
- Secrets, including connection strings and API keys, are sent to the service
  but never returned in deployment outputs.
