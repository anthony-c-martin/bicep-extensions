## Authentication

The extension calls the Microsoft Fabric REST API. Omit `accessToken` to use
`DefaultAzureCredential`, for example with an Azure CLI login or managed identity.
The identity needs permission to list resources for name lookups and to perform
the requested Fabric operations.

Alternatively, pass a short-lived Microsoft Entra token as a secure parameter:

```bicep
@secure()
param accessToken string

extension fabric with {
  accessToken: accessToken
}
```

A token can be acquired with the Azure CLI:

```bash
export FABRIC_TOKEN="$(az account get-access-token \
  --resource https://api.fabric.microsoft.com \
  --query accessToken -o tsv)"
```

```bicep title="main.bicepparam"
using 'main.bicep'

param accessToken = readEnvironmentVariable('FABRIC_TOKEN')
```

## Example

Create a workspace and a lakehouse inside it:

```bicep
targetScope = 'local'

@secure()
param accessToken string

extension fabric with {
  accessToken: accessToken
}

resource workspace 'Workspace' = {
  displayName: 'Analytics'
  description: 'Managed with Bicep'
}

resource lakehouse 'Lakehouse' = {
  workspaceId: workspace.id!
  displayName: 'Raw'
}
```

## Repeat deployments and definitions

- Most item types share a common shape: a `workspaceId` identifying the
  containing workspace, a required `displayName`, and an optional `definition`
  holding the item's serialised content.
- A matching display name can bring an existing workspace or item under management.
  Items match by workspace, type and name across folders. Multiple matches fail.
  Set `existingId` to select a specific workspace or item, including for renames.
- Each definition part needs a unique `path` and either UTF-8 `content` or
  base64 `payload`. Set `includeDefinitions: true` on the extension to retrieve
  supported definitions on reads. Keep credentials out of definitions.
- Declare `Domain` and `ItemConnections` as `existing` resources.

## Data Factory

Use `CopyJob.configuration` for batch copies from Azure SQL or a lakehouse into
a lakehouse. `DataPipeline.activities` supports `InvokeCopyJob`, `TridentNotebook`,
`Wait` and `Fail`. Use a raw `definition` instead for other activities or connectors.

The medallion sample needs a Fabric capacity and an existing Azure SQL connection.
Enabling its daily schedule **overwrites the destination bronze table** on each run.
For repeat deployments, give `ItemJobScheduler` an `existingId` or set
`manageSingleSchedule: true` if the item and job type should have only one schedule.

`ItemJob` starts a new run on **every deployment** with `execute: true` and a
`jobType`. To monitor an existing run instead, supply `jobInstanceId` without
`execute: true`. A timeout stops polling, not the Fabric job.
