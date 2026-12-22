import os

from bedrock_agentcore import BedrockAgentCoreApp  # must be imported before boto3
import boto3
from botocore.exceptions import ClientError

app = BedrockAgentCoreApp()

AGENT_NAME = os.environ.get("AGENT_NAME", "unknown")
REPORTS_BUCKET = os.environ["REPORTS_BUCKET"]
REPORT_KEY = os.environ["REPORT_KEY"]
ORDERS_TABLE = os.environ["ORDERS_TABLE"]

# The same code runs in every agent. It will TRY whatever it is asked to do;
# the agent's IAM identity decides whether AWS lets it.
# Clients are created after the bedrock_agentcore import, so they use
# credentials that carry this agent's identity.


def read_report():
    s3 = boto3.client("s3")
    return s3.get_object(Bucket=REPORTS_BUCKET, Key=REPORT_KEY)["Body"].read().decode()


def get_order(order_id):
    ddb = boto3.client("dynamodb")
    item = ddb.get_item(TableName=ORDERS_TABLE, Key={"orderId": {"S": order_id}}).get("Item")
    return {k: list(v.values())[0] for k, v in item.items()} if item else None


@app.entrypoint
def handler(payload, context):
    action = payload.get("action")
    try:
        if action == "read_report":
            data = read_report()
        elif action == "get_order":
            data = get_order(payload.get("order_id", "1001"))
        else:
            return {"agent": AGENT_NAME, "action": action, "result": "UNKNOWN_ACTION"}
        return {"agent": AGENT_NAME, "action": action, "result": "ALLOWED", "data": data}
    except ClientError as e:
        return {
            "agent": AGENT_NAME,
            "action": action,
            "result": "DENIED",
            "error": e.response["Error"]["Code"],
        }


if __name__ == "__main__":
    app.run()
