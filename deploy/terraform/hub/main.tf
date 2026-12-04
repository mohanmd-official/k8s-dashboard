# HUB account: the account whose EKS cluster runs EKS Lens.
# Creates the dashboard's own IAM role (via EKS Pod Identity) that may assume the spoke role in each account.
terraform {
  required_providers { aws = { source = "hashicorp/aws", version = ">= 5.40" } }
}

variable "hub_cluster_name" {
  description = "EKS cluster that will host EKS Lens. Empty = not hosted yet (no Pod Identity association)."
  type        = string
  default     = ""
}
variable "namespace" {
  type    = string
  default = "eks-lens"
}
variable "service_account" {
  type    = string
  default = "eks-lens"
}
variable "local_test_user" {
  description = "Also create IAM user eks-lens-local that may assume eks-lens-hub, for running EKS Lens on a laptop. Turn off once hosted."
  type        = bool
  default     = true
}
variable "spoke_role_arns" {
  description = "Roles EKS Lens may assume. Default: any role named eks-lens-* in any account (each user's role is still protected by their own External ID)."
  type        = list(string)
  default     = ["arn:aws:iam::*:role/eks-lens-*"]
}

data "aws_iam_policy_document" "trust" {
  statement {
    sid     = "HostedOnEks"
    actions = ["sts:AssumeRole", "sts:TagSession"]
    principals {
      type        = "Service"
      identifiers = ["pods.eks.amazonaws.com"]
    }
  }
  dynamic "statement" {
    for_each = var.local_test_user ? [1] : []
    content {
      sid     = "LocalTesting"
      actions = ["sts:AssumeRole"]
      principals {
        type        = "AWS"
        identifiers = [aws_iam_user.local[0].arn]
      }
    }
  }
}

# Laptop testing only: its keys go into EKS Lens > AWS accounts > Server identity.
resource "aws_iam_user" "local" {
  count = var.local_test_user ? 1 : 0
  name  = "eks-lens-local"
}
resource "aws_iam_user_policy" "local" {
  count = var.local_test_user ? 1 : 0
  name  = "AssumeHubRole"
  user  = aws_iam_user.local[0].name
  policy = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Resource = aws_iam_role.hub.arn }] })
}

resource "aws_iam_role" "hub" {
  name               = "eks-lens-hub"
  assume_role_policy = data.aws_iam_policy_document.trust.json
}

data "aws_iam_policy_document" "hub" {
  statement {
    sid       = "AssumeSpokes"
    actions   = ["sts:AssumeRole"]
    resources = var.spoke_role_arns
  }
  statement {
    sid       = "ShowOwnArnOnOnboardingPage"
    actions   = ["iam:GetRole"]
    resources = ["arn:aws:iam::*:role/eks-lens-hub"]
  }
}

resource "aws_iam_role_policy" "hub" {
  role   = aws_iam_role.hub.id
  policy = data.aws_iam_policy_document.hub.json
}

# Requires the "eks-pod-identity-agent" add-on on the hub cluster. Leave hub_cluster_name empty
# until EKS Lens is actually hosted.
resource "aws_eks_pod_identity_association" "eks_lens" {
  count           = var.hub_cluster_name == "" ? 0 : 1
  cluster_name    = var.hub_cluster_name
  namespace       = var.namespace
  service_account = var.service_account
  role_arn        = aws_iam_role.hub.arn
}

output "hub_role_arn" { value = aws_iam_role.hub.arn }
