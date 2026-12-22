import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as s3assets from 'aws-cdk-lib/aws-s3-assets';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as cr from 'aws-cdk-lib/custom-resources';

/**
 * Demo: two AgentCore Runtime agents (`reporting`, `orders`) share ONE
 * execution role and ONE image. The reports bucket admits only `reporting`
 * and the orders table admits only `orders`, because each resource policy
 * matches on the agent's IAM workload identity (aws:OriginIdentity/*), not
 * on the role.
 *
 * The IAM workload identity resources are preview. They are declared with
 * CfnResource (CloudFormation type names) so this works even if aws-cdk-lib
 * has no L1 constructs for them yet.
 */
export class AgentIdentityDemoStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const account = this.account;
    const region = this.region;
    const trustDomain = `${account}.aws.internal`;

    // ---- 1. Workload identity provider + AgentCore template ----------------
    const provider = new cdk.CfnResource(this, 'WorkloadIdentityProvider', {
      type: 'AWS::IAM::WorkloadIdentityProvider',
      properties: {
        ProviderName: 'agent-demo',
        Description: 'Demo provider for AgentCore agents',
        Scheme: 'SPIFFE',
        WorkloadIdentityDomain: trustDomain,
        ResourceScope: 'ACCOUNT',
      },
    });
    const providerArn = `arn:aws:iam::${account}:workload-identity-provider/agent-demo`;

    // Same path pattern and attestation policy that the AgentCore Runtime
    // template definition writes (per the AgentCore docs).
    const template = new cdk.CfnResource(this, 'RuntimeIdentityTemplate', {
      type: 'AWS::IAM::WorkloadIdentityTemplate',
      properties: {
        Name: 'agentcore-runtimes',
        WorkloadIdentityProviderArn: providerArn,
        PathPattern:
          '{aws:RequestedRegion}/bedrock-agentcore/runtime/' +
          '{aws:WorkloadAttestation/aws/bedrock-agentcore/RuntimeName}/' +
          '{aws:WorkloadAttestation/aws/bedrock-agentcore/RuntimeId}',
        AttestationPolicy: {
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Principal: { Service: 'bedrock-agentcore.amazonaws.com' },
              Action: 'sts:IssueWorkloadIdentityContext',
              Condition: { StringEquals: { 'aws:SourceAccount': account } },
            },
          ],
        },
      },
    });
    template.addDependency(provider);
    const templateArn = `arn:aws:iam::${account}:workload-identity-template/agentcore-runtimes`;

    // ---- 2. Shared execution role (deliberately has NO S3 permissions) -----
    const role = new iam.Role(this, 'SharedAgentRole', {
      assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com', {
        conditions: { StringEquals: { 'aws:SourceAccount': account } },
      }),
      description: 'Execution role shared by the reporting and orders agents',
    });
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents'],
        resources: [`arn:aws:logs:${region}:${account}:log-group:/aws/bedrock-agentcore/*`],
      }),
    );

    // ---- 3. Data, each locked to ONE agent identity -------------------------
    //   reports bucket (S3)    -> only the `reporting` agent
    //   orders table (DynamoDB) -> only the `orders` agent
    const rolePrincipal = new iam.ArnPrincipal(role.roleArn);
    const subjectFor = (agent: string) =>
      `spiffe://${trustDomain}/${region}/bedrock-agentcore/runtime/${agent}/${agent}-*`;

    // The three statements from the AgentCore docs: allow the role only with
    // this agent's identity, and deny the role with any other identity, no
    // identity, or an identity from another provider.
    const lockToAgent = (agent: string, actions: string[], resources: string[]) => [
      new iam.PolicyStatement({
        sid: `Allow${agent}`,
        effect: iam.Effect.ALLOW,
        principals: [rolePrincipal],
        actions,
        resources,
        conditions: {
          StringLike: { 'aws:OriginIdentity/Subject': subjectFor(agent) },
          StringEquals: { 'aws:OriginIdentity/Issuer': providerArn },
        },
      }),
      new iam.PolicyStatement({
        sid: `DenyRoleWithout${agent}`,
        effect: iam.Effect.DENY,
        principals: [rolePrincipal],
        actions,
        resources,
        conditions: { StringNotLike: { 'aws:OriginIdentity/Subject': subjectFor(agent) } },
      }),
      new iam.PolicyStatement({
        sid: 'DenyRoleWithOtherProvider',
        effect: iam.Effect.DENY,
        principals: [rolePrincipal],
        actions,
        resources,
        conditions: { StringNotEquals: { 'aws:OriginIdentity/Issuer': providerArn } },
      }),
    ];

    // 3a. Reports bucket
    const reportsBucket = new s3.Bucket(this, 'ReportsBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    for (const s of lockToAgent('reporting', ['s3:GetObject'], [reportsBucket.arnForObjects('*')])) {
      reportsBucket.addToResourcePolicy(s);
    }
    const reportKey = 'reports/weekly-support-2026-w51.csv';
    const seedReports = new s3deploy.BucketDeployment(this, 'SeedReports', {
      destinationBucket: reportsBucket,
      sources: [
        s3deploy.Source.data(
          reportKey,
          'week,tickets_opened,tickets_closed,avg_first_response_mins\n' +
            '2026-W51,412,398,14\n',
        ),
      ],
    });

    // 3b. Orders table. The ARN is built from the fixed name because a table's
    // resource policy can't reference the table's own ARN token.
    const tableName = 'iam-agents-demo-orders';
    const tableArn = `arn:aws:dynamodb:${region}:${account}:table/${tableName}`;
    const ordersTable = new dynamodb.Table(this, 'OrdersTable', {
      tableName,
      partitionKey: { name: 'orderId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      resourcePolicy: new iam.PolicyDocument({
        statements: lockToAgent('orders', ['dynamodb:GetItem'], [tableArn]),
      }),
    });
    const item = (orderId: string, customer: string, total: string, status: string) => ({
      PutRequest: {
        Item: {
          orderId: { S: orderId },
          customer: { S: customer },
          totalGbp: { N: total },
          status: { S: status },
        },
      },
    });
    const seedOrders = new cr.AwsCustomResource(this, 'SeedOrders', {
      onCreate: {
        service: 'DynamoDB',
        action: 'batchWriteItem',
        parameters: {
          RequestItems: {
            [tableName]: [
              item('1001', 'Jane Smith', '42.50', 'SHIPPED'),
              item('1002', 'Ali Khan', '18.00', 'REFUND_REQUESTED'),
            ],
          },
        },
        physicalResourceId: cr.PhysicalResourceId.of('seed-orders-v1'),
      },
      policy: cr.AwsCustomResourcePolicy.fromSdkCalls({ resources: [ordersTable.tableArn] }),
    });
    seedOrders.node.addDependency(ordersTable);

    // ---- 4. Container image: ECR repo + CodeBuild (no local Docker) --------
    const repo = new ecr.Repository(this, 'AgentRepo', {
      repositoryName: 'iam-agents-demo',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      emptyOnDelete: true,
    });
    repo.grantPull(role);

    // agent/ is uploaded to S3 as a zip; its hash is the image tag, so any
    // change to the agent code triggers a new build on the next deploy.
    const source = new s3assets.Asset(this, 'AgentSource', {
      path: path.join(__dirname, '..', 'agent'),
    });
    const imageTag = source.assetHash;

    const build = new codebuild.Project(this, 'AgentImageBuild', {
      source: codebuild.Source.s3({ bucket: source.bucket, path: source.s3ObjectKey }),
      environment: {
        // Native ARM64 build host, so no QEMU emulation is needed.
        buildImage: codebuild.LinuxArmBuildImage.AMAZON_LINUX_2023_STANDARD_3_0,
        computeType: codebuild.ComputeType.SMALL,
        privileged: true, // required for docker build
      },
      environmentVariables: {
        REPO_URI: { value: repo.repositoryUri },
      },
      timeout: cdk.Duration.minutes(20),
      buildSpec: codebuild.BuildSpec.fromObject({
        version: '0.2',
        phases: {
          pre_build: {
            commands: [
              'aws ecr get-login-password --region $AWS_DEFAULT_REGION | docker login --username AWS --password-stdin ${REPO_URI%%/*}',
            ],
          },
          build: { commands: ['docker build -t $REPO_URI:$IMAGE_TAG .'] },
          post_build: { commands: ['docker push $REPO_URI:$IMAGE_TAG'] },
        },
      }),
    });
    repo.grantPullPush(build);
    source.grantRead(build);

    // Custom resource: start the build, then poll until it finishes, so the
    // runtimes are only created once the image exists in ECR.
    const startBuildFn = new lambda.Function(this, 'StartBuildFn', {
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'index.handler',
      timeout: cdk.Duration.minutes(1),
      code: lambda.Code.fromInline(`
import boto3
cb = boto3.client("codebuild")
def handler(event, context):
    props = event["ResourceProperties"]
    if event["RequestType"] == "Delete":
        return {"PhysicalResourceId": event["PhysicalResourceId"]}
    b = cb.start_build(
        projectName=props["ProjectName"],
        environmentVariablesOverride=[{"name": "IMAGE_TAG", "value": props["ImageTag"], "type": "PLAINTEXT"}],
    )["build"]
    return {"PhysicalResourceId": props["ImageTag"], "Data": {"BuildId": b["id"]}}
`),
    });
    const checkBuildFn = new lambda.Function(this, 'CheckBuildFn', {
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'index.handler',
      timeout: cdk.Duration.minutes(1),
      code: lambda.Code.fromInline(`
import boto3
cb = boto3.client("codebuild")
def handler(event, context):
    if event["RequestType"] == "Delete":
        return {"IsComplete": True}
    build_id = event["Data"]["BuildId"]
    status = cb.batch_get_builds(ids=[build_id])["builds"][0]["buildStatus"]
    if status == "IN_PROGRESS":
        return {"IsComplete": False}
    if status == "SUCCEEDED":
        return {"IsComplete": True}
    raise Exception(f"Image build {build_id} ended with status {status}. See the CodeBuild logs.")
`),
    });
    startBuildFn.addToRolePolicy(
      new iam.PolicyStatement({ actions: ['codebuild:StartBuild'], resources: [build.projectArn] }),
    );
    checkBuildFn.addToRolePolicy(
      new iam.PolicyStatement({ actions: ['codebuild:BatchGetBuilds'], resources: [build.projectArn] }),
    );

    const buildProvider = new cr.Provider(this, 'ImageBuildProvider', {
      onEventHandler: startBuildFn,
      isCompleteHandler: checkBuildFn,
      queryInterval: cdk.Duration.seconds(20),
      totalTimeout: cdk.Duration.minutes(30),
    });
    const imageBuild = new cdk.CustomResource(this, 'ImageBuild', {
      serviceToken: buildProvider.serviceToken,
      properties: { ProjectName: build.projectName, ImageTag: imageTag },
    });
    const imageUri = `${repo.repositoryUri}:${imageTag}`;

    // ---- 5. Two runtimes, same role, same image, same template -------------
    // Runtime names can't contain hyphens (pattern [a-zA-Z][a-zA-Z0-9_]{0,47}).
    const runtimeArns: Record<string, string> = {};
    for (const name of ['reporting', 'orders']) {
      const runtime = new cdk.CfnResource(this, `Runtime${name}`, {
        type: 'AWS::BedrockAgentCore::Runtime',
        properties: {
          AgentRuntimeName: name,
          RoleArn: role.roleArn,
          AgentRuntimeArtifact: {
            ContainerConfiguration: { ContainerUri: imageUri },
          },
          NetworkConfiguration: { NetworkMode: 'PUBLIC' },
          ProtocolConfiguration: 'HTTP',
          PlatformVersion: 'V2',
          WorkloadIdentityTemplateArn: templateArn,
          // Both agents get the locations of BOTH data sources. Only the
          // identity decides which one they can actually read.
          EnvironmentVariables: {
            AGENT_NAME: name,
            REPORTS_BUCKET: reportsBucket.bucketName,
            REPORT_KEY: reportKey,
            ORDERS_TABLE: tableName,
          },
        },
      });
      runtime.addDependency(template);
      runtime.node.addDependency(role);
      runtime.node.addDependency(imageBuild);
      runtime.node.addDependency(seedReports);
      runtime.node.addDependency(seedOrders);
      runtime.node.addDependency(reportsBucket.policy!);
      runtimeArns[name] = runtime.getAtt('AgentRuntimeArn').toString();

      new cdk.CfnOutput(this, `${name}Arn`, { value: runtimeArns[name] });
    }

    new cdk.CfnOutput(this, 'ReportsBucketName', { value: reportsBucket.bucketName });
    new cdk.CfnOutput(this, 'OrdersTableName', { value: tableName });
    new cdk.CfnOutput(this, 'RoleArn', { value: role.roleArn });
    new cdk.CfnOutput(this, 'ImageUri', { value: imageUri });
    new cdk.CfnOutput(this, 'BuildProject', { value: build.projectName });
  }
}
