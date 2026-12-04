#!/usr/bin/env bash
# One-time setup of EKS Lens's own AWS identity, in YOUR account (the one that runs EKS Lens).
#   eks-lens-hub    role every customer role trusts (permanent; Pod Identity uses it when hosted)
#   eks-lens-local  IAM user that lets a laptop become eks-lens-hub (testing only; delete once hosted)
# Usage: ./scripts/setup-hub.sh [aws-profile]        (default profile: agenticai)
set -euo pipefail
P="${1:-agenticai}"
export AWS_PAGER=""
A=$(aws sts get-caller-identity --profile "$P" --query Account --output text)
HUB="arn:aws:iam::$A:role/eks-lens-hub"
LOCAL="arn:aws:iam::$A:user/eks-lens-local"
echo "Account $A (profile $P)"

if ! aws iam get-user --user-name eks-lens-local --profile "$P" >/dev/null 2>&1; then
  aws iam create-user --user-name eks-lens-local --profile "$P" >/dev/null && echo "✓ created user eks-lens-local"
else echo "• user eks-lens-local already exists"; fi
sleep 8   # new users take a few seconds before they can appear in a trust policy

TRUST='{"Version":"2012-10-17","Statement":[
 {"Sid":"HostedOnEks","Effect":"Allow","Principal":{"Service":"pods.eks.amazonaws.com"},"Action":["sts:AssumeRole","sts:TagSession"]},
 {"Sid":"LocalTesting","Effect":"Allow","Principal":{"AWS":"'"$LOCAL"'"},"Action":"sts:AssumeRole"}]}'
if ! aws iam get-role --role-name eks-lens-hub --profile "$P" >/dev/null 2>&1; then
  aws iam create-role --role-name eks-lens-hub --description "EKS Lens server identity" --max-session-duration 3600 \
    --assume-role-policy-document "$TRUST" --profile "$P" >/dev/null && echo "✓ created role eks-lens-hub"
else
  aws iam update-assume-role-policy --role-name eks-lens-hub --policy-document "$TRUST" --profile "$P" && echo "• role eks-lens-hub exists, trust policy updated"
fi
aws iam put-role-policy --role-name eks-lens-hub --policy-name AssumeCustomerRoles --profile "$P" \
  --policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":"sts:AssumeRole","Resource":"arn:aws:iam::*:role/eks-lens-*"}]}'
aws iam put-user-policy --user-name eks-lens-local --policy-name AssumeHubRole --profile "$P" \
  --policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":"sts:AssumeRole","Resource":"'"$HUB"'"}]}'
echo "✓ permissions set"

N=$(aws iam list-access-keys --user-name eks-lens-local --profile "$P" --query 'length(AccessKeyMetadata)' --output text)
if [ "$N" -ge 1 ]; then
  echo "• eks-lens-local already has $N access key(s). Reuse the one you saved, or delete it and run this again:"
  echo "    aws iam list-access-keys --user-name eks-lens-local --profile $P"
  echo "    aws iam delete-access-key --user-name eks-lens-local --access-key-id <AKIA...> --profile $P"
  exit 0
fi
read -r KID SECRET < <(aws iam create-access-key --user-name eks-lens-local --profile "$P" --query 'AccessKey.[AccessKeyId,SecretAccessKey]' --output text)

echo -n "Checking that eks-lens-local can become eks-lens-hub "
for i in $(seq 1 12); do
  if AWS_ACCESS_KEY_ID=$KID AWS_SECRET_ACCESS_KEY=$SECRET AWS_SESSION_TOKEN= AWS_PROFILE= \
     aws sts assume-role --role-arn "$HUB" --role-session-name check --query AssumedRoleUser.Arn --output text >/dev/null 2>&1; then
    echo "✓"; OK=1; break; fi
  echo -n "."; sleep 5
done
[ "${OK:-}" ] || echo " (not yet - IAM can take a minute; Check and save in the app will retry)"

cat <<OUT

Paste these into EKS Lens → AWS accounts → Server identity → Check and save:
  Hub role ARN       $HUB
  Access key ID      $KID
  Secret access key  $SECRET
(The secret is shown only now. EKS Lens stores it encrypted.)
OUT
