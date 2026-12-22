# IAM for agents demo (eu-west-2)

A small support platform runs two AgentCore Runtime agents on one execution role and one image:

| Agent | Job | Data it may read |
|---|---|---|
| `reporting` | Builds support stats | Reports bucket (S3): `reports/weekly-support-2026-w51.csv` |
| `orders` | Looks up customer orders | Orders table (DynamoDB): `iam-agents-demo-orders` |

Each resource policy admits only one agent's workload identity (`aws:OriginIdentity/Subject`).
The shared role has no S3 or DynamoDB permissions of its own.

IaC is CDK TypeScript because the Terraform AWS provider has no resources for IAM
workload identity providers or templates yet.

## What this demonstrates
Normally every agent that uses the same IAM role looks identical to AWS, so a resource policy can
only allow or deny the role. With IAM for agents (preview), each AgentCore runtime gets its own
verifiable identity (a SPIFFE ID such as
`spiffe://<account>.aws.internal/eu-west-2/bedrock-agentcore/runtime/orders/orders-<suffix>`).

The demo shows three things:
1. **Per-agent access control across services.** Both agents run identical code that will try
   either task. The bucket policy allows `s3:GetObject` only for the `reporting` identity, and the
   table's resource policy allows `dynamodb:GetItem` only for the `orders` identity. The role has
   no data permissions of its own, so the identity is the only thing that grants access. This is
   what you want when an agent is tricked (for example by prompt injection) into asking for data
   outside its job: the code tries, AWS refuses.
2. **Deny by default.** Each policy also denies the role when a call carries a different identity,
   no identity, or an identity from another provider.
3. **Attribution.** CloudTrail records each agent's identity in `userIdentity.onBehalfOf` on the
   `AssumeRole` event that starts its session.

## How to test it
1. Deploy with the steps under Run.
2. Run `python scripts/demo.py`. It asks each agent to do both tasks. Expected output:
   ```
   agent      action       result   detail
   reporting  read_report  ALLOWED  "week,tickets_opened,tickets_closed,...
   reporting  get_order    DENIED   AccessDeniedException
   orders     read_report  DENIED   AccessDenied
   orders     get_order    ALLOWED  {"orderId": "1001", "customer": "Jane Smith", ...
   ```
   (S3 and DynamoDB name the error differently.)
3. Run `bash scripts/cloudtrail.sh` after a few minutes. Expect `AssumeRole` entries with two
   different `spiffe://...` subjects, one containing `runtime/reporting/` and one containing
   `runtime/orders/`. `NO IDENTITY` means the identity wasn't attached.
4. Optional negative checks, in `lib/agent-identity-demo-stack.ts`:
   - Swap the agents: change `lockToAgent('reporting', ...)` to `lockToAgent('orders', ...)` for the
     bucket, and the reverse for the table. Redeploy and the ALLOWED/DENIED results swap.
   - Lock the bucket to an agent that doesn't exist, for example `lockToAgent('nobody', ...)`.
     Redeploy and both agents are denied the report. This shows the policy denies by default.
   - Call the bucket or table with the role's credentials alone, without the identity. It should be
     denied by the `DenyRoleWithout...` statement.
5. A 403 on the first invocation can be propagation delay for the new template. Retry after a few
   minutes.

Not tested yet. The expected outputs above come from the AWS docs and the code, not from a real run.

## Prerequisites
- Node 20+, Python 3 with boto3, AWS CLI, jq. Docker is **not** needed locally (see below).
- AWS credentials for an account with IAM for agents (preview) and AgentCore available in eu-west-2
- A principal allowed `iam:CreateWorkloadIdentityProvider`, `iam:CreateWorkloadIdentityTemplate`,
  `iam:PutWorkloadIdentityTemplateAttestationPolicy`, `iam:PassWorkloadIdentityTemplate`

## How the image is built
The agent image is built in AWS, not on your machine:
1. `cdk deploy` zips `agent/` and uploads it to the CDK assets bucket.
2. A CodeBuild project on a native ARM64 host runs `docker build` and pushes the image to the
   stack's ECR repo `iam-agents-demo`. The image tag is the hash of `agent/`.
3. A custom resource starts the build and waits for it to finish, so the runtimes are created only
   once the image exists. Changing anything in `agent/` triggers a new build on the next deploy.

If the build fails, the deploy fails with the build ID. The logs are in the CodeBuild console
(project name in the `BuildProject` stack output). The first deploy takes a few extra minutes for
the build.

## Run
```bash
npm install
npx cdk bootstrap aws://<account>/eu-west-2   # once
npm run deploy
python scripts/demo.py      # each agent ALLOWED only on its own data
bash scripts/cloudtrail.sh  # identities recorded in CloudTrail
npm run destroy
```

## Cost
Short answer: a one-off demo run costs well under $1. Nothing here bills while idle except storage.

| Item | Pricing | Demo estimate |
|---|---|---|
| IAM workload identity provider and template | No charge during the preview ([AWS docs](https://docs.aws.amazon.com/IAM/latest/UserGuide/workload-identity-getting-started.html)) | $0 |
| AgentCore Runtime (microVM, consumption) | Per second of CPU and memory used. The [pricing page](https://aws.amazon.com/bedrock/agentcore/pricing/) example uses $0.1276 per vCPU-hour and $0.0169 per GB-hour. CPU is not billed during I/O wait. Memory has a 128 MB minimum. | Two sessions of a few seconds each cost a fraction of a cent. Runtimes that are idle cost nothing. |
| AgentCore Identity | No extra charge when used through Runtime | $0 |
| ECR storage | Billed separately by image size (about $0.10 per GB-month, from memory, so check the ECR pricing page) | About $0.02 per month for a roughly 150 MB image |
| CodeBuild (image build) | Per build minute on `arm1.small` (check CodeBuild pricing for eu-west-2) | A few cents per deploy that changes `agent/`. Nothing between builds. |
| Build custom resource Lambdas | Standard Lambda rates, polling every 20 seconds during a build | Under $0.01 |
| S3 | Standard rates for one tiny object | Under $0.01 |
| DynamoDB (on-demand) | Per request plus storage for two tiny items | Under $0.01 |
| CloudWatch Logs | Ingestion and storage for runtime logs | Under $0.01 |
| CDK bootstrap and the seed-object Lambda | Standard Lambda and S3 rates | Under $0.01 |
| Data transfer | Standard EC2 rates | Negligible |

Notes:
- The Runtime rates above come from the pricing page's example, which looks like us-east-1 pricing. eu-west-2 rates may differ, so check the page for your region.
- The estimates are mine and not from AWS. They assume you invoke each agent a few times and run `npm run destroy` afterwards.
- Run `npm run destroy` to remove the stack. It deletes the ECR repo and its images, so ECR storage goes to $0.
- Not used here, so no cost: EKS, ECS, NAT gateways, load balancers, AWS Private CA (it charges for the CA and each certificate, so check AWS Private CA pricing before adding X.509 identities).

## Unverified (preview)
- The AWS docs show `aws:OriginIdentity/*` in S3 bucket policies. I haven't confirmed that DynamoDB
  resource policies evaluate those keys the same way during the preview. If `orders get_order` is
  denied too, that's the first thing to check.
- CloudFormation property names for the identity provider/template and `PlatformVersion: 'V2'`
  were written from the docs and not deployed. Fix against `cdk deploy` errors if any.
- Newly created templates can return 403 for a few minutes while they propagate.
