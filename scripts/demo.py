"""Ask each agent to do each task and show what its identity allows.

Usage: python scripts/demo.py
Reads runtime ARNs from the CloudFormation stack outputs.

Expected:
  reporting  read_report  ALLOWED
  reporting  get_order    DENIED
  orders     read_report  DENIED
  orders     get_order    ALLOWED
"""
import json
import uuid

import boto3

REGION = "eu-west-2"
STACK = "AgentIdentityDemo"

cfn = boto3.client("cloudformation", region_name=REGION)
outputs = {
    o["OutputKey"]: o["OutputValue"]
    for o in cfn.describe_stacks(StackName=STACK)["Stacks"][0]["Outputs"]
}
client = boto3.client("bedrock-agentcore", region_name=REGION)

tasks = [
    {"action": "read_report"},
    {"action": "get_order", "order_id": "1001"},
]

print(f"{'agent':<11}{'action':<13}{'result':<9}detail")
for agent in ("reporting", "orders"):
    for task in tasks:
        resp = client.invoke_agent_runtime(
            agentRuntimeArn=outputs[f"{agent}Arn"],
            runtimeSessionId=str(uuid.uuid4()) + "-demo-session",  # needs 33+ chars
            payload=json.dumps(task).encode(),
        )
        body = json.loads(resp["response"].read().decode())
        detail = body.get("error") or json.dumps(body.get("data"))[:60]
        print(f"{agent:<11}{task['action']:<13}{body['result']:<9}{detail}")
