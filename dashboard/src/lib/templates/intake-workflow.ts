// Importable, inactive n8n workflow. Credentials are bound by the owner in n8n,
// never embedded in a download or read from the container environment.
export const intakeWorkflow = {
  name: "Client intake and missing document alerts",
  active: false,
  settings: { executionOrder: "v1", saveDataSuccessExecution: "none", saveDataErrorExecution: "none" },
  nodes: [
    {
      id: "instructions", name: "Setup", type: "n8n-nodes-base.stickyNote", typeVersion: 1, position: [0, -320],
      parameters: {
        width: 720, height: 240,
        content: "## Before activating\nUse a dedicated IMAP inbox and set a separate header credential for the webhook. Send one file per email or multipart POST. An empty submission or a JSON status of 'missing' triggers a staff alert. Multiple files also require review.\n\nFor Paperless, set a Header Auth credential named Authorization with the value Token followed by a space and a restricted API token. Configure SMTP and both alert addresses. Test privately first.",
      },
    },
    {
      id: "upload", name: "Client upload", type: "n8n-nodes-base.webhook", typeVersion: 2, position: [0, 0],
      parameters: { httpMethod: "POST", path: "client-documents", authentication: "headerAuth", options: {} },
    },
    {
      id: "inbox", name: "Intake inbox", type: "n8n-nodes-base.emailReadImap", typeVersion: 2, position: [0, 220],
      parameters: { mailbox: "INBOX", downloadAttachments: true, format: "simple", options: {} },
    },
    {
      id: "check", name: "One document received", type: "n8n-nodes-base.if", typeVersion: 1, position: [280, 100],
      parameters: {
        conditions: {
          number: [{
            value1: "={{ $json.body?.status === 'missing' ? 0 : Object.keys($binary || {}).length }}",
            operation: "equal", value2: 1,
          }],
        },
      },
    },
    {
      id: "archive", name: "Send to Paperless", type: "n8n-nodes-base.httpRequest", typeVersion: 4.2, position: [560, 0],
      parameters: {
        method: "POST", url: "http://paperless:8000/api/documents/post_document/",
        authentication: "genericCredentialType", genericAuthType: "httpHeaderAuth",
        sendBody: true, contentType: "multipart-form-data",
        bodyParameters: { parameters: [{
          parameterType: "formBinaryData", name: "document", inputDataFieldName: "={{ Object.keys($binary)[0] }}",
        }] },
        options: {},
      },
    },
    {
      id: "alert", name: "Alert intake team", type: "n8n-nodes-base.emailSend", typeVersion: 2.1, position: [560, 220],
      parameters: {
        fromEmail: "", toEmail: "", subject: "Document intake needs review", emailFormat: "text",
        text: "=Missing document or unexpected attachment count. Check intake record {{ $json.body?.reference || $json.messageId || $execution.id }}.",
        options: {},
      },
    },
  ],
  connections: {
    "Client upload": { main: [[{ node: "One document received", type: "main", index: 0 }]] },
    "Intake inbox": { main: [[{ node: "One document received", type: "main", index: 0 }]] },
    "One document received": { main: [
      [{ node: "Send to Paperless", type: "main", index: 0 }],
      [{ node: "Alert intake team", type: "main", index: 0 }],
    ] },
  },
};
