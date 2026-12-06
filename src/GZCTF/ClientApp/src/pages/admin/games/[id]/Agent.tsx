import { FC } from 'react'
import { Navigate, useParams } from 'react-router'

const AdminGameAgentRedirect: FC = () => {
  const { id } = useParams()
  return <Navigate to={`/games/${id}/monitor/agent`} replace />
}

export default AdminGameAgentRedirect
