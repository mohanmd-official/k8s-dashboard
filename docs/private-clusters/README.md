# Private EKS clusters (SSM tunnel)

Clusters whose API endpoint is private-only can't be reached over the internet, from a laptop or from a hosted EKS Lens. EKS Lens reaches them through **AWS Systems Manager port forwarding** to a small instance inside the cluster's VPC.

```
EKS Lens ──(assume customer role)──▶ ssm:StartSession ──▶ instance tagged eks-lens-tunnel=true ──▶ private API :443
```

- **Authentication is unchanged:** same role, same External ID, same EKS token, same access entry.
- **Only the network route changes.** EKS Lens opens `127.0.0.1:<port>` and still checks the cluster's TLS certificate against the real endpoint name.
- **No inbound ports, SSH, VPN or public IP.** The instance only makes outbound HTTPS connections to Systems Manager.

## Per-cluster setting

**AWS accounts → Edit → Test connection** shows a **Network** choice next to each cluster:

| Choice | Route |
|---|---|
| **Auto** (default) | Public endpoint if the cluster has one, otherwise the SSM tunnel |
| **Public endpoint** | Always direct (e.g. you're on a VPN that reaches the private endpoint) |
| **Private (SSM tunnel)** | Always through the tunnel (e.g. public endpoint limited to IPs you're not on) |

Changing it re-runs the test straight away. **Save** keeps it.

## Setup (once per VPC, in the cluster's account and region)

1. **Role permissions:** update the EKS Lens stack (`eks-lens-account-role.yaml`) with the latest template and keep `AllowSsmTunnel = yes`. It adds:
   - `ssm:StartSession` on instances tagged `eks-lens-tunnel=true`, using only the port-forwarding document
   - `ssm:TerminateSession` on its own sessions
   - `ec2:DescribeInstances`, to find the instance
2. **Tunnel instance:** create a stack from `deploy/cloudformation/eks-lens-ssm-tunnel.yaml`:

   | Parameter | Value |
   |---|---|
   | VpcId | the cluster's VPC |
   | SubnetId | a private subnet with a NAT gateway, or VPC endpoints for `ssm`, `ssmmessages`, `ec2messages` |
   | ClusterSecurityGroupIds | each private cluster's **cluster security group** (EKS → cluster → Networking) |

   The stack creates a `t4g.nano` (Amazon Linux 2023, about $3/month), an instance role with `AmazonSSMManagedInstanceCore`, a security group with no inbound rules, and a 443 rule on each cluster security group. It tags the instance `eks-lens-tunnel=true`.
   - An existing bastion works too: tag it `eks-lens-tunnel=true`, make sure it's online in **Systems Manager → Fleet Manager**, and allow 443 from it to the cluster security group.
3. **Where EKS Lens runs:** install the Session Manager plugin. On a Mac: `brew install --cask session-manager-plugin`. The Docker image already includes it.

## Behaviour

- One tunnel per account + cluster, opened on first use and reused. It closes after 15 minutes idle, or when the account is edited or removed. If it drops, the next request reopens it.
- Logs, live logs, pod shell, kubectl console, YAML apply: everything works the same through the tunnel.

## Troubleshooting

| Message | Fix |
|---|---|
| `Session Manager plugin is not installed` | `brew install --cask session-manager-plugin`, restart EKS Lens |
| `no running instance tagged eks-lens-tunnel=true in vpc-…` | Create the tunnel stack in that VPC, or tag an existing SSM-managed instance |
| `could not start an SSM session … AccessDenied` | Update the EKS Lens stack with the latest template (`AllowSsmTunnel = yes`) |
| `did not open within 25s` | Instance not online in Fleet Manager (no route to SSM), or the cluster security group lacks the 443 rule |
| `access OK` never appears but no error | Check the cluster's access entry for the EKS Lens role (same as public clusters) |
