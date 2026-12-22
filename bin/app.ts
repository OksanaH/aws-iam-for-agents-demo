import * as cdk from 'aws-cdk-lib';
import { AgentIdentityDemoStack } from '../lib/agent-identity-demo-stack';

const app = new cdk.App();
new AgentIdentityDemoStack(app, 'AgentIdentityDemo', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: 'eu-west-2',
  },
});
