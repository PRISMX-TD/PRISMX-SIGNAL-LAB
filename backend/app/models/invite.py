"""邀请链接和代理层级 / invite links and the agent tree"""
from sqlalchemy import (
    Boolean, Column, DateTime, ForeignKey, Index, Integer, String, UniqueConstraint, text,
)

from app.core.database import Base
from .common import _now, _uuid


class InviteLink(Base):
    """邀请链接：管理员生成的带标记推广链接。code 进 URL（?ref=code），label 是
    管理员起的标记名；用户经链接注册时 label 快照进 users.plan_note、code 写进
    users.invite_code 做永久归因。临时下线合作用 is_active 停用。

    删除（DELETE /admin/invite-links/{id}，rev 37）分两种，取决于有没有人归因到它：
    - 没有任何用户 invite_code == code → 硬删：行与 invite_link_agents 行一起删。码被释放、
      将来可能重新生成——安全，因为没有人挂在这个码上（promo_funnel_daily 只按文本记码，
      作为软指标历史保留）。
    - 有人归因 → 软删：写 deleted_at、置 is_active=False、删掉代理行；行本身保留，所以
      new_unique_code 仍视此码为已占用，老用户永远不会被错误归因到一条新链接上。用户的
      invite_code / plan_note 不动。软删后的链接不出现在默认列表、不能再改/指派、
      点击不计、注册不归因；管理端带 includeDeleted 才会返回（用户表的归因列靠它显示名字）。
    Admin-generated promo link. `code` goes into the URL (?ref=code); at
    registration the label is snapshotted into users.plan_note and the code
    into users.invite_code for permanent attribution. Retire temporarily by
    flipping is_active. Deleting (rev 37) is HARD when no user carries the code
    (row + agent rows removed; the code may be regenerated, which is safe since
    nobody is attributed to it) and SOFT otherwise: deleted_at is set,
    is_active cleared and agent rows removed, but the row stays so the code is
    never reissued and old users are never misattributed. Users' invite_code /
    plan_note are untouched. Soft-deleted links are hidden from the default list,
    reject edits/assignments, count no clicks and attribute no signups; the admin
    list returns them only with includeDeleted (for the users table's labels).
    """
    __tablename__ = "invite_links"

    id = Column(String, primary_key=True, default=_uuid)
    code = Column(String, unique=True, nullable=False, index=True)
    label = Column(String, nullable=False)
    # 点击计数：软指标（限流兜底但防不了刷量，跨设备点击也不计）；注册数才是硬数。
    # Soft metric — rate-limited but not abuse-proof, and cross-device clicks
    # are invisible; registrations are the hard number.
    clicks = Column(Integer, nullable=False, default=0)
    is_active = Column(Boolean, nullable=False, default=True)
    # 经此链接注册是否自动开通 PRO 免费试用。默认关——上线当天不能让存量合作
    # 链接突然开始发放会员。天数取全局 trial_days，不做每条链接单独配置；全局
    # trial_enabled 是总闸，它关着时本开关一律不生效（见 invite.py 的
    # _trial_grant_days，那是唯一的判定处）。
    # nullable=True 是为存量行留的：补列后它们是 NULL，声明 NOT NULL 会与库里
    # 的实际状态不符（同 User.phone_required 的取舍）。迁移会把它们回填成
    # False，读取处再一律 bool() 兜底。
    # Whether registering through this link auto-grants the PRO free trial.
    # Defaults off. Duration always comes from the global trial_days; the global
    # trial_enabled switch is the master gate (see _trial_grant_days in
    # invite.py, the single place that decides). nullable=True mirrors
    # User.phone_required: pre-existing rows are NULL after the column is added,
    # so NOT NULL would contradict the actual database state. The migration
    # backfills them to False and every read wraps in bool().
    grants_trial = Column(Boolean, default=False, nullable=True)
    # rev 35：比赛推广链接。非空 = 这条链接属于某场比赛（软引用，不建外键——与生产
    # ALTER 路径一致；创建后不可改）。索引 idx_invite_links_competition 只在
    # database._migrate_columns 的统一索引块里建，这里刻意不写 index=True。
    # rev 35: competition promo link. Non-null = belongs to a competition (soft
    # reference, no FK, immutable after creation). Its index lives only in the
    # unified index block of _migrate_columns, hence no index=True here.
    competition_id = Column(String, nullable=True)
    # 渠道标签（自由文本 ≤32，如「FB广告」「微信群」），统计可按它汇总。
    # Channel tag (free text ≤32, e.g. "FB ads"); stats can group by it.
    channel = Column(String, nullable=True)
    # rev 36：代理专属开户链接（Make Capital 的 https 地址，见 services/open_account.py）。
    # 只给非比赛链接用；这条链接带来的访客在比赛页点「开户」时跳这里，否则用比赛自己的。
    # rev 36: the agent's own open-account URL (an https Make Capital link, see
    # services/open_account.py). Non-competition links only; visitors attributed to
    # this link are sent here from a competition's open-account button.
    open_account_url = Column(String, nullable=True)
    # rev 37：软删时间（见类注释）。NULL = 未删除。
    # rev 37: soft-delete timestamp (see the class docstring). NULL = not deleted.
    deleted_at = Column(DateTime, nullable=True)
    # rev 50：链接主人（必须是代理，即 agent_nodes 里有节点）。取代 invite_link_agents 表——
    # 那张表自 rev 47 起就是一条链接一行，本质就是一列。主人只决定「以后经这条链接注册的人
    # 归谁」（写进 users.agent_user_id）；换主人、删链接都不改已注册客户的归属。比赛推广链接
    # 不能有主人。软删的链接保留主人，便于追溯。软引用，理由同 competition_id。
    # rev 50: the link's owner (must be an agent). Replaces invite_link_agents,
    # which has been one row per link since rev 47. The owner only decides who
    # future signups through this link belong to; changing owners or deleting
    # the link never moves existing customers. Competition links have none.
    owner_user_id = Column(String, nullable=True, index=True)
    owner_assigned_by = Column(String, nullable=True)
    owner_assigned_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=_now)


class InviteLinkAgent(Base):
    """**rev 50 起停止读写**，由 invite_links.owner_user_id 取代；表留一版以便回滚，下一版删除。
    rev 50: no longer read or written (replaced by invite_links.owner_user_id);
    kept for one release so a rollback still finds its data.

    邀请链接的「代理」指派：管理员把一条链接指派给某个用户，该用户就能在
    /agent 页看到这条链接的点击数、注册人数与经它注册的用户名单（只读）。

    「代理」不是角色。users.role 不改、权益不变——代理身份完全由「本表里有没有
    这个人的行」派生（见 services/agents.py 的 is_agent）。这样后端所有 require_admin
    判定与前端所有 role === 'admin' 判定都不必碰，也不会出现代理被误当成半个
    管理员的可能。一个人可持有多条链接（一条链接只能有一个代理，见下）；取消指派删本表
    的行即可，不碰 invite_links。删除链接（硬删或软删）时本表该链接的行一并删除。

    An invite link's "agent" assignment: an admin assigns a link to a user, who
    can then see that link's clicks, signups and the (read-only) list of users
    it brought in on the /agent page. "Agent" is not a role: users.role is
    untouched and entitlements are unchanged — agent-ness is derived purely from
    having a row here (see is_agent in routers/invite.py), so no require_admin
    or role === 'admin' check anywhere needs to know about it. Many links per
    agent; unassigning deletes the row here and leaves invite_links alone.
    Deleting a link (hard or soft) removes its rows here too.

    rev 47（代理层级）起**一条链接只属于一个代理**（uq_invite_link_agents_link）：客户按
    users.invite_code 归到链接、再按链接归到代理，一条链接挂两个代理时客户就说不清挂在
    树的哪个位置。上下级关系不在本表，见 AgentNode。
    Since rev 47 (agent hierarchy) a link has exactly one agent: customers hang off
    links and links off agents, so a shared link would put its customers in two
    places in the tree. Parent/child lives in AgentNode, not here.
    """
    __tablename__ = "invite_link_agents"
    __table_args__ = (
        UniqueConstraint("link_id", "user_id", name="uq_invite_link_agent"),
        # 老库由 _migrate_columns 补建（先查重，有重复就跳过并告警，不挡启动）。
        # Built for old databases by _migrate_columns (skipped with a warning on duplicates).
        Index("uq_invite_link_agents_link", "link_id", unique=True),
    )

    id = Column(String, primary_key=True, default=_uuid)
    link_id = Column(String, ForeignKey("invite_links.id"), nullable=False, index=True)
    # 代理页每次打开都按 user_id 查「我的链接」，所以单独建索引。
    # The agent page looks up "my links" by user_id on every open, hence the index.
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    # 指派人（管理员）。审计行另有一份，这里留着是为了列表里能直接显示，不必反查。
    # The assigning admin. The audit log has its own copy; kept here so the list
    # can show it without a reverse lookup.
    assigned_by = Column(String, ForeignKey("users.id"), nullable=True)
    created_at = Column(DateTime, default=_now)


class AgentNode(Base):
    """代理层级树上的一个节点（rev 47，2026-10-24 产品决定）。

    每个代理一行：parent_user_id 为空 = 一级代理，否则指向上级代理。
    depth 是层级（一级 = 1），冗余存一份，是为了「不能超过最大层级」与「只有一级能改」
    这两条判定不必每次沿树往上数。

    rev 50 起本表是「谁是代理、上级是谁」的**唯一来源**（设计 2026-10-27）：有节点就是代理，
    与持有几条链接无关；上级只看 parent_user_id，不再从任何人的 invite_code 推。

    树怎么长出来：管理员任命（可选上级，默认一级）；或一级代理在自己整棵树里把某个普通客户
    升为代理，新节点的上级是这个客户当时的归属代理（users.agent_user_id）；二级起（最后一级
    除外，10-28）只能升自己的直属客户。管理员可以把一个代理连同子树改挂到别处
    （services/agent_tree.move_node）。

    可见范围：一个代理看得到归属在自己与所有下级名下的客户、以及所有下级代理本人；
    看不到上级与同级。写权限：升代理见上；只有一级代理能撤代理；改会员看 can_set_plan（rev 51，
    只有管理员能开关，与层级无关），其余只读（自己链接的开户网址除外）。

    撤销（见 services/agent_tree.remove_node）：他的客户与链接转给他的上级（一级则变成平台的），
    下级代理整体上移一级挂到他的上级下面。

    One node of the agent tree (rev 47). Since rev 50 this table is the single
    source of who is an agent and who their parent is: a node makes an agent,
    regardless of links held, and the parent is parent_user_id only. depth
    (top = 1) is stored so the max-depth and top-level-only checks never walk
    the tree. Admins appoint (any parent, default top) and re-parent; a
    top-level agent promotes a customer in their tree, whose parent becomes the
    customer's owning agent (users.agent_user_id); lower agents, except at the
    last level, promote their own direct customers only. An agent sees the customers
    owned by themselves and every descendant plus the descendant agents; only
    top-level agents revoke, and changing plans needs can_set_plan
    (rev 51, set by admins only, any level). Removal hands customers and links to the parent
    and lifts the subtree one level.
    """
    __tablename__ = "agent_nodes"

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, unique=True, index=True)
    # 上级代理；NULL = 一级。按它查「我的直属下级」，所以建索引。
    # The parent agent; NULL = top level. Indexed for "my direct children" lookups.
    parent_user_id = Column(String, ForeignKey("users.id"), nullable=True, index=True)
    depth = Column(Integer, nullable=False, default=1)
    # 谁让他成为代理：一级是指派链接的管理员，下级是点「升为代理」的一级代理。
    # Who made them an agent: the assigning admin for top level, else the promoting agent.
    created_by = Column(String, ForeignKey("users.id"), nullable=True)
    created_at = Column(DateTime, default=_now)
    # rev 51：能不能在代理页给自己整支团队的客户改会员。只有管理员能开关，默认关，与层级无关
    # （一级代理也要管理员开）。节点随撤销删掉，权限也就跟着没了。
    # rev 51: may change plans for their whole team's customers. Admin-only switch,
    # off by default, independent of level; it goes away with the node on revoke.
    # server_default：迁移里的回填直接 INSERT 本表、不带这一列。/ Raw backfill INSERTs omit it.
    can_set_plan = Column(Boolean, nullable=False, default=False, server_default=text("FALSE"))
    # rev 53：能不能看自己**直属**客户的交易报告与人格。只有管理员能开关，默认关（2026-11-22 产品决定）。
    # rev 53: may view their direct customers' trading reports and personas. Admin-only, off by default.
    can_view_reports = Column(Boolean, nullable=False, default=False, server_default=text("FALSE"))
