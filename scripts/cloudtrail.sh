#!/usr/bin/env bash
# Show the agent identities CloudTrail recorded on the shared execution role's AssumeRole events.
# Events appear in eu-west-2 only, and can take several minutes to show up.
# Usage: bash scripts/cloudtrail.sh [hours]   (default: last 24 hours)
set -euo pipefail
REGION=eu-west-2
HOURS=${1:-24}
ROLE_ARN=$(aws cloudformation describe-stacks --region "$REGION" --stack-name AgentIdentityDemo \
  --query "Stacks[0].Outputs[?OutputKey=='RoleArn'].OutputValue" --output text)

# Look up by the role ARN as the event's resource, so other roles' AssumeRole
# events don't crowd these out. --max-items makes the CLI page through results.
aws cloudtrail lookup-events --region "$REGION" \
  --lookup-attributes AttributeKey=ResourceName,AttributeValue="$ROLE_ARN" \
  --start-time "$(date -u -d "$HOURS hours ago" +%Y-%m-%dT%H:%M:%SZ)" \
  --max-items 1000 --output json \
  | jq -r '.Events[].CloudTrailEvent | fromjson
      | select(.eventName == "AssumeRole")
      | [.eventTime, .requestParameters.roleSessionName,
         (.userIdentity.onBehalfOf.subject // "NO IDENTITY (plain role credentials)")] | @tsv'
