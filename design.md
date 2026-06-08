# AuthorityOS

### Temporary AI Institutions Powered by Programmable Authority

AuthorityOS is an experimental multi-agent system that explores a simple question: what happens when AI agents can dynamically acquire, delegate, and revoke authority as part of their reasoning process?

Most agent systems treat permissions as infrastructure hidden behind the scenes. AuthorityOS treats authority itself as the primary object being computed. Instead of giving a single agent broad permissions and a fixed set of tools, the system creates temporary AI institutions that emerge to solve a task, evolve as needed, and dissolve when the task is complete.

When a user submits a goal and budget, such as launching a marketing campaign or conducting market research, a Venice-powered Manager Agent first determines what capabilities are required. Rather than directly performing the work, it designs an authority structure. It creates specialist agents, allocates budgets, defines permission boundaries, and delegates authority through ERC-7710.

As execution progresses, the institution evolves. A Research Agent may discover that it needs access to a premium data source. Instead of relying on a preconfigured tool, it can acquire the capability through an x402-enabled service. If the task becomes more specialized, the Research Agent can create a Trend Specialist and redelegate a subset of its authority. New agents can appear, receive limited permissions, perform a task, and disappear once they are no longer needed.

The central user experience is a live authority graph. Users can watch authority flow from their MetaMask Smart Account into a hierarchy of temporary agents. Every edge in the graph represents a real ERC-7710 delegation, and every change reflects an actual authority decision made by the system. The graph continuously evolves as agents create sub-agents, acquire capabilities, spend budgets, and revoke permissions.

Venice AI serves as the reasoning layer that drives the evolution of the institution. It determines when new specialists should be created, how budgets should be allocated, whether acquiring a new capability is worth the cost, and when authority should be revoked. Rather than generating content alone, Venice acts as an operating system for organizational design and authority management.

MetaMask Smart Accounts provide the root authority for the system. Users upgrade their account to a Smart Account and grant narrowly scoped permissions that allow the institution to operate within predefined limits. ERC-7710 is the foundation of the project, enabling the creation, delegation, redelegation, and revocation of authority throughout the lifecycle of the institution.

x402 is used for dynamic capability acquisition. Agents can purchase access to data feeds, AI services, analytics tools, or other capabilities as needed during execution. This allows the institution to evolve beyond the capabilities that were originally available at startup.

All authority-related transactions are executed through the 1Shot Permissionless Relayer. Smart Account upgrades, ERC-7710 delegations, redelegations, and revocations are relayed through 1Shot while gas is paid in supported stablecoins. Relayer webhooks provide real-time transaction updates that are reflected directly in the authority graph.

The demo begins with a user creating a mission and granting a budget through their MetaMask Smart Account. The system then generates an authority graph, creates specialist agents through ERC-7710 delegations, acquires capabilities through x402, and dynamically evolves the organization as the task progresses. Once the mission is complete, permissions are revoked, budgets are reclaimed, and the institution dissolves. What remains is the user's original account and a visual history of how authority flowed through the system.

AuthorityOS is ultimately an exploration of programmable authority. Rather than asking how intelligent agents should perform work, it asks how intelligent agents should organize, distribute, and govern authority while performing that work.
