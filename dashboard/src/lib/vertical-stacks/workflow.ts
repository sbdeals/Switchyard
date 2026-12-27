import type { Definition } from "./types";

/** An inactive import for n8n. Credentials are bound inside n8n after import. */
export function inboxWorkflow({ name, inbox, id }: Definition): string | undefined {
  if (!inbox) return;
  const { tasks, dueHours } = inbox;
  // Expressions are fixed at compile time. Form submissions are data only.
  const body = `={{ JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'createTask',
    params: {
      project_id: 1,
      title: (${JSON.stringify(tasks)}.includes($json.Task) ? $json.Task : 'Review') + ' ' + String($json.Reference).replace(/[^A-Za-z0-9-]/g, '').slice(0, 40),
      tags: [${JSON.stringify(tasks)}.includes($json.Task) ? $json.Task : 'Review'],
      date_due: $now.plus({hours:${dueHours}}).toFormat('yyyy-MM-dd HH:mm')
    }
  }) }}`;
  return JSON.stringify({
    name, active: false, settings: { executionOrder: "v1" },
    nodes: [
      {
        id: "intake", name: "Staff form", type: "n8n-nodes-base.formTrigger", typeVersion: 2.2,
        position: [0, 0], webhookId: id,
        parameters: {
          authentication: "basicAuth", formTitle: name, formDescription: "Use a reference number only. Leave personal details out.",
          formFields: { values: [
            { fieldLabel: "Reference", requiredField: true },
            { fieldLabel: "Task", fieldType: "dropdown", fieldOptions: { values: tasks.map(option => ({ option })) }, requiredField: true },
          ] },
          options: {},
        },
      },
      {
        id: "board", name: "Queue follow-up", type: "n8n-nodes-base.httpRequest", typeVersion: 4.2,
        position: [300, 0], parameters: {
          method: "POST", url: "http://board/jsonrpc.php", authentication: "genericCredentialType",
          genericAuthType: "httpBasicAuth", sendBody: true, specifyBody: "json", jsonBody: body,
          options: { redirect: { redirect: { followRedirects: false } } },
        },
      },
    ],
    connections: { "Staff form": { main: [[{ node: "Queue follow-up", type: "main", index: 0 }]] } },
  }, null, 2);
}
