#!/usr/bin/env bash
# What a customer does, from the command line instead of the CloudFormation console:
# creates the EKS Lens role + EKS access entries in ONE account and region.
# Usage: ./scripts/connect-account.sh <aws-profile> <region> <external-id> <cluster1,cluster2,...> [hub-role-arn]
#   external-id: from EKS Lens (Connect AWS account → External ID, or the user menu)
set -euo pipefail
P="$1"; R="$2"; EXT="$3"; CLUSTERS="$4"
HUB="${5:-arn:aws:iam::203874373290:role/eks-lens-hub}"
ROLE="eks-lens-${EXT:5:8}"
export AWS_PAGER=""
cd "$(dirname "$0")/.."
aws cloudformation deploy --profile "$P" --region "$R" --stack-name "$ROLE" \
  --template-file deploy/cloudformation/eks-lens-account-role.yaml \
  --capabilities CAPABILITY_NAMED_IAM CAPABILITY_AUTO_EXPAND \
  --parameter-overrides HubRoleArn="$HUB" ExternalId="$EXT" RoleName="$ROLE" ClusterNames="$CLUSTERS"
ARN=$(aws cloudformation describe-stacks --profile "$P" --region "$R" --stack-name "$ROLE" \
  --query "Stacks[0].Outputs[?OutputKey=='RoleArn'].OutputValue" --output text)
echo; echo "Role ARN to paste into EKS Lens → Connect AWS account:"; echo "  $ARN"
