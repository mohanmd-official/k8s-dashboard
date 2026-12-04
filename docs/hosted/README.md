# EKS Lens as a hosted website (v0.4)

Run EKS Lens once in AWS and let people use it from any browser: they sign in, connect their own AWS accounts with an IAM role, and see only their own clusters. Nothing is installed or configured on anyone's laptop.

```
 Browser (anyone) ──HTTPS──▶ ALB ──▶ EKS Lens pod  (DEPLOYMENT_MODE=hosted)
                                      │  login page, one private workspace per user
                                      │  identity: eks-lens-hub (EKS Pod Identity, no keys)
                                      │
                                      │  sts:AssumeRole  role ARN + that user's External ID
                     ┌────────────────┼────────────────┐
                     ▼                ▼                ▼
             user A: account 1   user A: account 2   user B: account 3
             role eks-lens-xxxx  role eks-lens-xxxx  role eks-lens-yyyy ──▶ EKS clusters
                                      │
                         RDS PostgreSQL: users, sessions, accounts, cost history, activity log
```

## 0. Test it on your laptop first

The laptop runs exactly what the cloud will run, with one difference: the server reaches the hub role `eks-lens-hub` through a small IAM user instead of Pod Identity. Customers' roles trust `eks-lens-hub` in both cases, so nothing changes for them when you move to EKS.

```
 Laptop:  eks-lens-local (IAM user, keys saved in the app) ─AssumeRole─▶ eks-lens-hub
 Hosted:  EKS Pod Identity ─────────────────────────────────────────────▶ eks-lens-hub
                                                                              │ AssumeRole + customer's External ID
                                                                              ▼
                                                              customer role eks-lens-xxxx ──▶ EKS clusters
```

1. Once, in your own account (203874373290): create the role `eks-lens-hub` and the user `eks-lens-local`, either with `deploy/terraform/hub` (`terraform apply`, leave `hub_cluster_name` empty) or by following **AWS accounts → Server identity → Create the hub role and the local user** in the app. Create an access key for `eks-lens-local`.
2. Start in hosted mode: `npm run start:hosted` and open http://localhost:8080. Create the admin account.
3. **AWS accounts → Server identity**: hub role ARN `arn:aws:iam::203874373290:role/eks-lens-hub` + the `eks-lens-local` key → **Check and save**.
4. Act as a customer: **Connect AWS account → Don't have a role yet? → Download the CloudFormation template**, create the stack in the account to connect (enter its cluster names), paste the `RoleArn` output, **Test connection**, **Connect**.

When you host it later: delete the `eks-lens-local` key and user (or `local_test_user = false`), set `hub_cluster_name`, and deploy. The database (users, accounts) can be moved over or started fresh.

## 1. What a user sees

1. Opens the site → **login page**. The very first account becomes the **admin**. After that, new sign-ups wait for an admin to approve them (`SIGNUP_MODE=approval`, the default). Admins can also add users directly.
2. **AWS accounts → Connect AWS account** shows:
   - the EKS Lens identity to trust (`eks-lens-hub` ARN)
   - their **personal External ID** (`eksl-…`)
   - a **Download CloudFormation template** button, already filled in for them
3. In their AWS account they create a stack from that template (CloudFormation → Create stack → Upload a template file), entering the cluster names for that region. The stack creates:
   - an IAM role `eks-lens-<id>` that trusts only `eks-lens-hub` **with their External ID**
   - read permissions (EKS, prices, optionally Secrets Manager)
   - an **EKS access entry** on each listed cluster
4. They paste the `RoleArn` output back, pick regions, click **Test connection**. The test signs in, finds the clusters and checks access inside each one. Then **Connect account**.

Users see only their own accounts, clusters, cost history and activity. Admins manage users but cannot see other people's AWS accounts.

## 2. Why one user can't use another user's role

The External ID is generated per user and **forced by the server** for role accounts in hosted mode. Even if user B pastes user A's role ARN, EKS Lens assumes it with B's External ID, and AWS refuses. This is the standard protection against the "confused deputy" problem used by Datadog, Vantage and others.

When two users connect the same cluster (each with their own role), EKS Lens fetches the cluster data **once** and shares it. It shares only with users whose own role passed an access check against that cluster in the last 10 minutes, so nobody sees a cluster their role can't read.

## 3. Install

Prerequisites: an EKS cluster to host it (e.g. `cd-internal-shared-eks`) with the AWS Load Balancer Controller and the `eks-pod-identity-agent` add-on; an RDS PostgreSQL database; an ACM certificate.

```bash
# 1. Hub identity (once, in the hosting account)
cd deploy/terraform/hub
terraform apply -var hub_cluster_name=<hosting-cluster> -var local_test_user=false
#   -> role eks-lens-hub (Pod Identity), may assume arn:aws:iam::*:role/eks-lens-* (each still protected by External IDs)

# 2. Database + encryption key secrets
kubectl create namespace eks-lens
kubectl -n eks-lens create secret generic eks-lens-db  --from-literal=url='postgres://eks_lens:<password>@<rds-endpoint>:5432/eks_lens?sslmode=require'
kubectl -n eks-lens create secret generic eks-lens-key --from-literal=key="$(openssl rand -base64 32)"

# 3. Image
docker build -f deploy/Dockerfile -t <acct>.dkr.ecr.<region>.amazonaws.com/eks-lens:0.5.0 .
docker push <acct>.dkr.ecr.<region>.amazonaws.com/eks-lens:0.5.0

# 4. App (edit image, hostname, certificate ARN first)
kubectl apply -f deploy/k8s/eks-lens.yaml
```

Open the site and create the admin account. That's the whole setup.

Optional: upload `deploy/cloudformation/eks-lens-account-role.yaml` to an S3 bucket and set `CFN_TEMPLATE_URL`. The connect page then also shows a one-click **Launch stack** button.

### Network reach to users' clusters
The pod calls each cluster's Kubernetes API endpoint, exactly like `kubectl` does.
- Public endpoints: allow the hosting VPC's NAT gateway IPs in `publicAccessCidrs`.
- Private-only endpoints: VPC peering or Transit Gateway to the hosting VPC, and the cluster security group must allow 443 from it.

## 4. Settings

| Env var | Default | Meaning |
|---|---|---|
| `DEPLOYMENT_MODE` | `local` (image: `hosted`) | `hosted`: users connect with an IAM role only, External ID forced per user. `npm run start:hosted` runs this on a laptop |
| `ALLOW_ACCESS_KEYS` | `false` | Hosted only: also offer access key + secret on the Connect form |
| `SIGNUP_MODE` | `approval` | `approval`: admin approves new users. `open`: anyone can sign up. `closed`: only admins add users |
| `DATABASE_URL` | SQLite file | PostgreSQL connection string (use it for any hosted install) |
| `EKSL_SECRET_KEY` | `data/secret.key` | 32-byte base64 key that encrypts stored access keys |
| `COOKIE_SECURE` | auto (HTTPS) | Force the `Secure` cookie flag |
| `HUB_ROLE_ARN` | empty | The role customers trust (`eks-lens-hub`). Can also be set in the app (Server identity), which wins. If the server is already that role (Pod Identity) it is used directly, otherwise the server assumes it |
| `CFN_TEMPLATE_URL` | empty | Public S3 URL of the template, enables the Launch stack button |
| `FLEET_REFRESH_SECONDS` | `300` | How often the fleet overview refreshes each cluster |
| `WRITE_ENABLED`, `WRITE_ALLOWED_USERS`, `EXEC_ALLOWED_USERS`, `REVEAL_ALLOWED_USERS` | on / everyone | Limit changes, shells and secret values to named emails |
| `ALLOW_LOCAL_CREDENTIALS` | `false` | Also offer AWS CLI profile / server default credentials on the Connect form (laptop testing only) |

## 5. Security summary

- Passwords: scrypt with a random salt. Sessions: random 256-bit token in an `HttpOnly`, `SameSite=Lax` (and `Secure` over HTTPS) cookie, stored only as a SHA-256 hash; 7-day lifetime, 12 hours idle timeout; ended on password change or when an admin disables the user.
- Login rate limit: 10 attempts per 15 minutes per IP + email. Login errors don't reveal whether an email exists.
- Cross-site protection: every change request and WebSocket must come from the EKS Lens site itself.
- Every endpoint checks that the cluster or account belongs to the signed-in user (404 otherwise).
- No AWS keys are needed for the recommended role method. Access keys, if used, are AES-256-GCM encrypted.
- Activity log per user (admins can view everyone's): sign-ins, failed sign-ins, secret reveals, shells, every change.

## 6. Cost

AWS API calls used by EKS Lens (STS, EKS, Kubernetes API, Price List, spot prices) are free. Each cluster is fetched once a minute while someone is looking at it, no matter how many people are, and the fleet view refreshes every 5 minutes. Browser tabs in the background stop refreshing.

| 50 users watching 5 clusters, 8 h × 22 days | Per month |
|---|---|
| Pod (1 vCPU / 2 GiB) on an existing cluster | ~$15 |
| ALB | ~$20 |
| RDS PostgreSQL db.t4g.micro | ~$15 |
| NAT processing for cluster data (~55 GB) | ~$3 |
| Data out to browsers (~160 GB, first 100 GB free, compressed) | ~$5 |
| **Total** | **≈ $55–60** |

## 7. Moving from your laptop setup (v0.2)

- On first start, v0.3 moves accounts you added in the app into the first admin's workspace, keeping their role ARN and External ID (`eks-lens`).
- Your existing `eks-lens-spoke` roles trust your SSO role. For the hosted app, either re-create the accounts with the CloudFormation template, or add `arn:aws:iam::203874373290:role/eks-lens-hub` to their trust policy **and** change the External ID condition to your new personal ID (shown in the user menu).
- `DEPLOYMENT_MODE=local` (the default for `npm start`) still allows AWS CLI profile accounts, so your laptop setup keeps working, now behind a login.
